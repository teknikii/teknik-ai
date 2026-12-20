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

function defaultCtx() {
  const st = common.store();
  return {
    store: st,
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
const view = (e) => ({ id: e.id, name: e.name, repo: e.repo, quant: e.quant, size: e.size, roles: e.roles || [], present: e.present !== false,
  vision: !!e.mmproj, source: e.source, labels: e.labels || null, tuning: e.tuning, fit: e.tuning && e.tuning.fit, fitLabel: e.tuning && e.tuning.fitLabel, measured: e.measured || null });

registerOp('ops.list', async () => listOps(), { describe: 'list the operations this engine supports' });
registerOp('models.list', async (a, c) => ({ models: c.store.list().map(view), roles: c.store.roles(), freeDisk: c.store.freeBytes() }), { describe: 'installed models and which role each holds' });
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
  const choice = await resolveChoice(a);
  const entry = c.store.add(choice, a.curated ? { id: String(a.curated), name: choice.name } : {});
  const job = startJob('models.add', async (progress) => {
    await c.store.download(entry.id, { onProgress: progress });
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
  const text = read(p.swapConfig) || read(p.extrasYaml);
  const at = text.search(/^\s*"?image"?\s*:/m);
  if (at < 0) return { installed: false };
  const block = text.slice(at, at + 4000).split(/\n(?=\s{2}"?[\w-]+"?\s*:\s*$)/m)[0];
  const m = block.match(/--diffusion-model\s+(\S+)/) || block.match(/(?:^|\s)(?:-m|--model)\s+(\S+)/);
  const file = m ? require('path').basename(m[1].replace(/["']/g, '')) : null;
  return { installed: true, file, family: imageFamily(file || '') };
}, { describe: 'which image model the image entry runs' });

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

// {curated:'qwen3-8b'} | {repo, quant} | {repo, file}
async function resolveChoice(a) {
  const hf = common.requireHf(); const { curatedChoice } = common.requireHf('store');
  if (a.curated) { const c = hf.curated.byId(String(a.curated)); if (!c) throw new Error(`no curated model ${a.curated}`); return curatedChoice(c); }
  if (!a.repo) throw new Error('give a repo (and a quant) or a curated id');
  const d = await hf.describeRepo(String(a.repo), common.hardware(), { token: common.readConfig().hfToken });
  const row = a.file ? d.quants.find((x) => x.files.some((f) => f.path === a.file)) : (a.quant ? d.quants.find((x) => x.quant.toUpperCase() === String(a.quant).toUpperCase()) : d.quants.find((x) => x.recommended));
  if (!row) throw new Error('that quantization was not found in the repo');
  return { ...hf.choiceFrom(String(a.repo), row, a.vision === false ? null : d.mmproj, a.role || null, d.info), labels: null };
}

module.exports = { registerOp, run, listOps, startJob, jobs, resolveChoice, defaultCtx, ops };

// Lifecycle ops (status, updates, doctor, logs, bench, bug report) register themselves here, then the
// dashboard ops (memory, context, history, connection, settings, folders, extras).
require('./lifecycle');
require('./dashboard-ops');

