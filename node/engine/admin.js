'use strict';
// Engine admin operations: one registry (op name -> handler) used by the CLI and by Teknik Core over the
// node protocol ({t:'engine_admin', id, op, args} -> {t:'engine_admin_result', id, ok, result|error}).
// Other commands add ops with registerOp(); the transport never changes.
const crypto = require('crypto');
const common = require('./common');

const ops = new Map(); // name -> {handler(args, ctx), destructive, describe}
// Dashboard metadata ({id, title, section, local}) comes from the shared action list (packages/core-ops), so
// the TUI and the desktop app show the same actions.
function registerOp(name, handler, meta = {}) { ops.set(name, { handler, destructive: !!meta.destructive, describe: meta.describe || '' }); }
function listOps() {
  let byRemote = () => null; try { byRemote = common.requireCoreOps().byRemote; } catch { /* old install */ }
  return [...ops.entries()].map(([name, o]) => { const a = byRemote(name); return { name, destructive: o.destructive, describe: o.describe, ...(a ? { action: a.id, title: a.title, section: a.section, local: a.local } : {}) }; });
}

// Long operations (downloads) run as jobs; callers poll jobs.get.
const jobs = new Map(); // id -> {id, op, status:'running'|'done'|'error', progress:{done,total,bps}, result, error, startedAt}
function startJob(op, fn) {
  const id = crypto.randomUUID();
  const job = { id, op, status: 'running', progress: { done: 0, total: 0 }, result: null, error: null, startedAt: new Date().toISOString() };
  jobs.set(id, job);
  Promise.resolve().then(() => fn((p) => { job.progress = { done: p.done, total: p.total, bps: p.bps || 0 }; }))
    .then((r) => { job.status = 'done'; job.result = r; })
    .catch((e) => { job.status = 'error'; job.error = e.message; });
  // keep the last 50 jobs
  if (jobs.size > 50) jobs.delete(jobs.keys().next().value);
  return job;
}

// ctx: {store (ModelStore), loaded(): Promise<string[]> (model ids loaded right now), apply(opts)}
async function run(op, args = {}, ctx = defaultCtx()) {
  const o = ops.get(op);
  if (!o) throw Object.assign(new Error(`unknown engine operation: ${op}`), { code: 'unknown_op' });
  if (o.destructive && args.confirm !== true) throw Object.assign(new Error(`${op} changes or deletes things: send confirm:true`), { code: 'confirm' });
  return o.handler(args || {}, ctx);
}

// The one model manager (model-manager.js, the same one the desktop runtime uses) over this computer's store and
// engine.json. Running downloads are shared between requests.
const downloads = new Map();
function modelManager(st) {
  const { ModelManager } = require('./model-manager');
  return new ModelManager({ store: st, hw: () => common.hardware(), modelsDir: common.paths().models, downloads,
    settings: { get: () => common.readConfig(), patch: (p) => common.writeConfig(p) } });
}

function defaultCtx() {
  const st = common.store();
  return {
    store: st,
    get models() { return modelManager(st); },
    apply: (opts = {}) => common.applyConfig({ st, ...opts }),
    loaded: async () => {
      try {
        const backend = common.readConfig().backend || 'http://127.0.0.1:8080';
        const r = await fetch(`${backend}/running`, { signal: AbortSignal.timeout(2000) });
        const j = await r.json(); const roles = st.roles();
        return (j.running || []).map((x) => roles[x.model]).filter(Boolean);
      } catch { return []; }
    },
  };
}

// ---------- model ops ----------
// fitLabel: the fit rule (hf-models/fit.js) worked out now for this computer and the model's own context, when the
// store and hardware are given; otherwise the label saved when the model was added.
function liveFit(e, store, hw) {
  if (!store || !hw || !store.descOf) return null;
  try { const f = common.requireHf('fit').fitFor(store.descOf(e), hw, e.tuning && e.tuning.ctx ? { ctx: e.tuning.ctx } : {}); return f; } catch { return null; }
}
const view = (e, store, hw) => {
  const f = liveFit(e, store, hw);
  return { id: e.id, name: e.name, repo: e.repo, quant: e.quant, size: e.size, roles: e.roles || [], present: e.present !== false,
    vision: !!e.mmproj, source: e.source, labels: e.labels || null, tuning: e.tuning, fit: e.tuning && e.tuning.fit,
    fits: f ? f.fit : undefined, fitLabel: f ? f.label : e.tuning && e.tuning.fitLabel, measured: e.measured || null };
};

registerOp('ops.list', async () => listOps(), { describe: 'list the operations this engine supports' });
registerOp('models.list', async (a, c) => ({ models: (() => { const hw = common.hardware(); return c.store.list().map((x) => view(x, c.store, hw)); })(), roles: c.store.roles(), freeDisk: c.store.freeBytes() }), { describe: 'installed models and which role each holds' });
registerOp('models.rescan', async (a, c) => ({ adopted: c.store.rescan() }), { describe: 'adopt GGUF files already in the models folder' });
registerOp('models.assign', async (a, c) => { const roles = c.store.assign(a.id === null ? null : String(a.id), a.role); if (a.apply !== false) await c.apply(); return { roles }; },
  { destructive: true, describe: 'point a role (main, coder, quick) at a model and restart the engine' });
registerOp('models.swap', async (a, c) => { const roles = c.store.swap(a.a, a.b); if (a.apply !== false) await c.apply(); return { roles }; },
  { destructive: true, describe: 'swap the models of two roles' });
registerOp('models.edit', async (a, c) => { const e = c.store.edit(String(a.id), { name: a.name, tuning: a.tuning || {} }); if (a.apply !== false && c.store.list().find((x) => x.id === e.id).roles.length) await c.apply(); return { model: view({ ...e, roles: c.store.list().find((x) => x.id === e.id).roles }) }; },
  { destructive: true, describe: 'rename a model or change its tuning (ctx, n-cpu-moe, ngl, vision, extra args, auto)' });
registerOp('models.delete', async (a, c) => { const r = c.store.remove(String(a.id), { force: !!a.force, loaded: await c.loaded() }); if (r.unassigned.length && a.apply !== false) await c.apply(); return r; },
  { destructive: true, describe: 'delete a model from disk (force when it holds a role)' });
registerOp('models.search', async (a) => { const hf = common.requireHf(); return a.uncensored ? hf.searchUncensored({ token: common.readConfig().hfToken }) : hf.search(a.query, { next: a.next, token: common.readConfig().hfToken }); },
  { describe: 'search Hugging Face for GGUF models (never filtered)' });
registerOp('models.describe', async (a) => { const hf = common.requireHf(); return hf.describeRepo(String(a.repo), common.hardware(), { token: common.readConfig().hfToken }); },
  { describe: 'quantizations of a repo with size and fit for this machine' });
// Download a model (a Hugging Face repo + quant, or a curated id) and optionally give it a role. Returns a job.
registerOp('models.add', async (a, c) => {
  const mm = c.models || modelManager(c.store);
  const entry = await mm.register(a);
  const job = startJob('models.add', async (progress) => {
    await mm.downloadEntry(entry.id, entry.name, { autoMain: false, onProgress: progress });
    if (a.role) { c.store.assign(entry.id, a.role); if (a.apply !== false) await c.apply(); }
    return { model: view({ ...c.store.get(entry.id), roles: a.role ? [a.role] : [] }) };
  });
  return { job: { id: job.id, status: job.status }, model: entry.id };
}, { destructive: true, describe: 'download a model (repo + quant, or a curated id); role makes it a replacement' });
// Any Hugging Face link (or owner/repo[:file.gguf|:QUANT]): without download, what it points at with the fit
// of every quantization; with download:true (and confirm), the same as models.add for that file.
registerOp('models.link', async (a, c) => {
  const hf = common.requireHf();
  const r = await hf.resolveLink(String(a.ref || ''), common.hardware(), { token: common.readConfig().hfToken });
  if (!a.download) return r;
  if (a.confirm !== true) throw Object.assign(new Error('models.link with download changes things: send confirm:true'), { code: 'confirm' });
  const row = a.quant ? r.quants.find((x) => x.quant.toUpperCase() === String(a.quant).toUpperCase()) : r.pick;
  if (!row) throw new Error('that quantization was not found in the repo');
  return run('models.add', { repo: r.ref.repo, file: row.first, role: a.role, apply: a.apply, confirm: true }, c);
}, { describe: 'any Hugging Face link: check it (quants with fit), or download:true to download it (role optional)' });
registerOp('jobs.get', async (a) => { const j = jobs.get(String(a.id)); if (!j) throw new Error('no such job'); return j; }, { describe: 'progress of a running download' });
// ---------- image model (Image Studio) ----------
// Which diffusion model the Engine's "image" entry runs, so Teknik can preset sensible steps/guidance.
registerOp('image.info', async () => {
  const p = common.paths();
  const read = (f) => { try { return require('fs').readFileSync(f, 'utf8'); } catch { return ''; } };
  return imageInfo(read(p.swapConfig) || read(p.extrasYaml));
}, { describe: 'which image model the image entry runs' });

// The "image" entry of a llama-swap config (text) -> {installed, file?, family?}. The desktop runtime uses it too.
function imageInfo(text) {
  const at = String(text || '').search(/^\s*"?image"?\s*:/m);
  if (at < 0) return { installed: false };
  const block = text.slice(at, at + 4000).split(/\n(?=\s{2}"?[\w-]+"?\s*:\s*$)/m)[0];
  const m = block.match(/--diffusion-model\s+(\S+)/) || block.match(/(?:^|\s)(?:-m|--model)\s+(\S+)/);
  const file = m ? require('path').basename(m[1].replace(/[\\"']/g, '')) : null;
  return { installed: true, file, family: imageFamily(file || '') };
}

function imageFamily(f) {
  const n = f.toLowerCase();
  if (n.includes('chroma')) return 'chroma';
  if (n.includes('z_image') || n.includes('z-image')) return 'z_image';
  if (n.includes('qwen') && n.includes('image')) return 'qwen_image';
  if (n.includes('flux') && n.includes('schnell')) return 'flux_schnell';
  if (n.includes('flux')) return 'flux';
  if (n.includes('sd3')) return 'sd3';
  if (n.includes('xl')) return 'sdxl';
  return 'unknown';
}

registerOp('engine.apply', async (a, c) => c.apply({ restart: a.restart !== false }), { destructive: true, describe: 'rewrite the llama-swap config and restart (rolls back if it fails)' });
registerOp('engine.restart', async () => { common.service('restart', 'swap'); return { ok: true }; }, { destructive: true, describe: 'restart the model server' });

// {curated:'qwen3-8b'} | {repo, quant} | {repo, file}: the choice the model store registers.
async function resolveChoice(a) { return (await modelManager(common.store()).resolveChoice(a)).choice; }

module.exports = { registerOp, run, listOps, startJob, jobs, resolveChoice, defaultCtx, modelManager, ops, view, imageInfo };

// Lifecycle ops (status, updates, doctor, logs, bench, bug report) register themselves here, then the
// dashboard ops (memory, context, history, connection, settings, folders, extras).
require('./lifecycle');
require('./dashboard-ops');

