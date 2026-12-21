'use strict';
// Engine admin ops for a Teknik Core that runs inside the desktop app (or `teknik-core serve`). The Core's
// admin pages send {t:'engine_admin', op, args} over the node link; the headless `teknik-core` answers them with
// node/engine/admin.js, which works on ~/.local/share/teknik and systemd. Here the same ops work on this App
// instead: its Engine (model store, models folders, llama-swap child process) and its own settings.
//
// createAdminOps(app) -> {list(), run(op, args)}; App.startNodeLink passes it to startNode as opts.admin.
// Only the ops listed here are advertised to the Core. Updates, autostart, components, the speed test and bug
// reports belong to the desktop app itself, so they are left out and the Core says "not supported".
const path = require('path');
const os = require('os');

function createAdminOps(app) {
  const admin = require('../../node/engine/admin');
  const hf = () => require('../hf-models');
  const ops = new Map(); // name -> {handler(args), destructive, describe}
  const R = (name, handler, meta = {}) => ops.set(name, { handler, destructive: !!meta.destructive, describe: meta.describe || '' });
  const e = () => app.engine;
  const token = () => app.settings.get().hfToken || undefined;
  const running = () => e().state.status === 'running';
  // A changed model or role reaches the model server by a restart (only when it runs).
  const apply = async () => { if (!running()) return { restarted: false }; await e().restart(); return { restarted: true }; };
  const confirmErr = (op) => Object.assign(new Error(`${op} changes or deletes things: send confirm:true`), { code: 'confirm' });
  const view = admin.view;
  const rolesOf = (id) => (e().store.list().find((x) => x.id === id) || { roles: [] }).roles;
  const hwFit = () => ({ ...app.hw, vramBytes: (app.hw.gpu && app.hw.backend !== 'cpu' && app.hw.gpu.vramTotal) || 0, ramBytes: app.hw.ramTotal });

  async function run(op, args = {}) {
    const o = ops.get(op);
    if (!o) throw Object.assign(new Error(`unknown engine operation: ${op}`), { code: 'unknown_op' });
    if (o.destructive && (!args || args.confirm !== true)) throw confirmErr(op);
    return o.handler(args || {});
  }
  function list() {
    let byRemote = () => null; try { byRemote = require('../core-ops').byRemote; } catch { /* no action list */ }
    return [...ops.entries()].map(([name, o]) => { const a = byRemote(name); return { name, destructive: o.destructive, describe: o.describe, ...(a ? { action: a.id, title: a.title, section: a.section, local: a.local } : {}) }; });
  }

  R('ops.list', async () => list(), { describe: 'list the operations this computer supports' });

  // ---------- models ----------
  R('models.list', async () => ({ models: (() => { const hw = app.fitHw ? app.fitHw() : hwFit(); return e().store.list().map((x) => view(x, e().store, hw)); })(), roles: e().store.roles(), freeDisk: e().store.freeBytes() }), { describe: 'installed models and which role each holds' });
  R('models.rescan', async () => e().rescan(), { describe: 'adopt GGUF files already in the models folders' });
  R('models.assign', async (a) => {
    const id = a.id === null ? null : String(a.id);
    if (a.apply === false) { e().store.assign(id, a.role); e().emit('models'); return { roles: e().store.roles() }; }
    return { roles: await e().setRole(id, a.role) };
  }, { destructive: true, describe: 'point a role (main, coder, quick) at a model and restart the model server' });
  R('models.swap', async (a) => { const roles = e().store.swap(a.a, a.b); e().emit('models'); if (a.apply !== false) await apply(); return { roles }; },
    { destructive: true, describe: 'swap the models of two roles' });
  R('models.edit', async (a) => {
    const patch = { name: a.name, tuning: a.tuning || {} };
    const ent = a.apply === false ? e().store.edit(String(a.id), patch) : await e().editModel(String(a.id), patch);
    if (a.apply === false) e().emit('models');
    return { model: view({ ...ent, roles: rolesOf(ent.id) }) };
  }, { destructive: true, describe: 'rename a model or change its tuning' });
  R('models.delete', async (a) => {
    const id = String(a.id);
    if (!e().entry(id)) throw Object.assign(new Error(`no model ${id}`), { status: 404 });
    // Same rule as the headless store: a model holding a role needs force. Checked before the server stops.
    if (!a.force && rolesOf(id).length) e().store.remove(id, { force: false });
    return e().deleteModel(id, { force: !!a.force });
  }, { destructive: true, describe: 'delete a model from disk (force when it holds a role)' });
  R('models.search', async (a) => (a.uncensored ? hf().searchUncensored({ token: token() }) : hf().search(a.query, { next: a.next, token: token() })),
    { describe: 'search Hugging Face for GGUF models (never filtered)' });
  R('models.describe', async (a) => hf().describeRepo(String(a.repo), hwFit(), { token: token() }), { describe: 'quantizations of a repo with size and fit for this machine' });
  R('models.add', async (a) => {
    const mm = e().models;
    const entry = await mm.register(a);
    const job = admin.startJob('models.add', async (progress) => {
      await mm.downloadEntry(entry.id, entry.name, { autoMain: !a.role, onProgress: progress });
      if (a.role) { if (a.apply === false) e().store.assign(entry.id, a.role); else await e().setRole(entry.id, a.role); }
      return { model: view({ ...e().store.get(entry.id), roles: rolesOf(entry.id) }) };
    });
    return { job: { id: job.id, status: job.status }, model: entry.id };
  }, { destructive: true, describe: 'download a model (repo + quant, or a curated id); role makes it a replacement' });
  R('models.link', async (a) => {
    const r = await hf().resolveLink(String(a.ref || ''), hwFit(), { token: token() });
    if (!a.download) return r;
    if (a.confirm !== true) throw confirmErr('models.link with download');
    const row = a.quant ? r.quants.find((x) => x.quant.toUpperCase() === String(a.quant).toUpperCase()) : r.pick;
    if (!row) throw new Error('that quantization was not found in the repo');
    return run('models.add', { repo: r.ref.repo, file: row.first, role: a.role, apply: a.apply, confirm: true });
  }, { describe: 'any Hugging Face link: check it (quants with fit), or download:true to download it (role optional)' });
  R('jobs.get', async (a) => { const j = admin.jobs.get(String(a.id)); if (!j) throw new Error('no such job'); return j; }, { describe: 'progress of a running download' });
  R('models.folders', async (a) => {
    const mm = e().models;
    let adopted = [];
    if (a.action === 'add' || a.action === 'remove' || a.action === 'primary') {
      if (a.confirm !== true) throw confirmErr('models.folders');
      const d = path.resolve(String(a.path || '').replace(/^~(?=$|[\\/])/, os.homedir()));
      if (a.action === 'add') adopted = mm.addFolder(d).adopted;
      if (a.action === 'remove') mm.removeFolder(d);
      if (a.action === 'primary') { const before = new Set(mm.list().map((x) => x.id)); mm.setModelsDir(d); adopted = mm.list().map((x) => x.id).filter((id) => !before.has(id)); }
    }
    return { modelsDir: path.resolve(mm.modelsDir), folders: mm.folders(), adopted };
  }, { describe: 'models folders: list, or action add|remove|primary with a path (new downloads go to the primary one)' });

  // ---------- context ----------
  R('context.get', async (a) => {
    const st = e().store; const hw = hwFit();
    return { models: st.list().filter((x) => x.present).map((x) => ({ ...st.contextOf(x, hw, a.preview && a.preview.id === x.id ? a.preview : {}), roles: x.roles })), vram: hw.vramBytes, kvTypes: ['f16', 'q8_0', 'q4_0'], flashAttn: ['auto', 'on', 'off'] };
  }, { describe: 'context, KV cache type and flash attention per model, with the GPU memory each needs' });
  R('context.set', async (a) => {
    const was = running();
    await app.contextSet(a);
    return { model: e().store.contextOf(e().store.get(String(a.id)), hwFit()), restarted: was && running() };
  }, { destructive: true, describe: 'change context, KV cache (f16, q8_0, q4_0) or flash attention (auto, on, off) and restart safely' });

  // ---------- the model server (a child process of this app, not a system service) ----------
  const control = (action) => async () => { await e()[action](); return { action, ok: true }; };
  R('swap.start', control('start'), { destructive: true, describe: 'start the model server' });
  R('swap.stop', control('stop'), { destructive: true, describe: 'stop the model server (frees GPU memory)' });
  R('swap.restart', control('restart'), { destructive: true, describe: 'restart the model server' });
  R('engine.restart', control('restart'), { destructive: true, describe: 'restart the model server' });
  R('engine.apply', async (a) => {
    if (a.restart === false) return { restarted: false };
    if (running()) await e().restart(); else if (e().installed().length) await e().start(); else return { restarted: false };
    return { restarted: true };
  }, { destructive: true, describe: 'rewrite the llama-swap config and restart the model server' });
  R('image.info', async () => admin.imageInfo(e().swapConfig()), { describe: 'which image model the image entry runs' });

  // ---------- status, logs, health ----------
  R('engine.status', async () => {
    const s = app.snapshot(); const st = app.settings.get(); const live = s.live || {}; const g = app.hw.gpu || {};
    const link = app.node ? app.node.status() : null;
    return {
      engine: { version: s.version, selfUpdatable: false, lastUpdate: null, app: true },
      components: { 'llama.cpp': (st.engine && st.engine.llamaTag) || (e().engineInstalled() ? 'installed' : null), 'llama-swap': (st.engine && st.engine.swapTag) || (e().engineInstalled() ? 'installed' : null) },
      backend: e().extrasBackend(),
      services: { modelServer: running() ? 'active' : e().state.status === 'starting' ? 'activating' : e().state.status === 'error' ? 'failed' : 'inactive', engine: 'active', modelServerHealthy: running() ? await e().ping() : false },
      autostart: 'set in the Teknik Core app',
      hardware: { gpu: { vendor: g.vendor || null, name: g.name || null, vramTotal: g.vramTotal || null, vramUsed: live.vramUsed ?? null, busyPercent: live.gpuBusy ?? null, tempC: live.gpuTempC ?? null, powerW: null },
        cpuTempC: live.cpuTempC ?? null, ramTotal: os.totalmem(), ramFree: os.freemem(), loadAvg: os.loadavg()[0], cpus: os.cpus().length },
      core: link ? { url: link.core, connected: !!link.connected, since: link.since, lastError: link.lastError } : { url: null, connected: null },
      host: os.hostname(), uptimeS: Math.round(os.uptime()),
    };
  }, { describe: 'versions, the model server, GPU, memory and the Core link' });
  R('logs.get', async (a) => {
    const which = a.unit === 'swap' || a.unit === 'model-server' ? 'swap' : 'engine';
    const n = Math.min(Math.max(Number(a.lines) || 200, 10), 2000);
    let redact = (t) => t; try { redact = require('../../node/engine/lifecycle').redact; } catch { /* no lifecycle */ }
    const lines = e().logs.filter((l) => (which === 'swap' ? l.src === 'engine' : l.src !== 'engine')).slice(-n).map((l) => redact(`${l.t} ${l.line}`));
    return { unit: which, lines };
  }, { describe: 'recent log lines (secrets removed)' });
  R('doctor.run', async () => {
    const h = app.health();
    const checks = h.checks.map((c) => ({ id: c.id, title: c.title, status: c.ok ? 'ok' : 'fail', detail: c.detail, fix: '', autofix: false }));
    return { status: h.ok ? 'ok' : 'fail', checks };
  }, { describe: 'check the GPU, model runtime, models, model server, disk and Core' });

  // ---------- memory and chat history (live in the Core) ----------
  const core = () => app.coreApi();
  R('memory.list', async (a) => (a.view === 'overview' ? (await core()).memoryOverview() : { memories: await (await core()).memories({ q: a.q }) }), { describe: 'memories (q searches; view=overview adds project instructions and Crew notes)' });
  R('memory.add', async (a) => (await core()).addMemory(String(a.text || '')), { describe: 'remember something' });
  R('memory.edit', async (a) => (await core()).editMemory(a.id, String(a.text || '')), { destructive: true, describe: 'change a memory' });
  R('memory.forget', async (a) => (await core()).forgetMemory(a.id), { destructive: true, describe: 'forget a memory' });
  R('history.get', async () => (await core()).history(), { describe: 'chat history policy: recent messages sent word for word, summarize older ones' });
  R('history.set', async (a) => (await core()).setHistory({ ...(a.recent !== undefined ? { recent: Number(a.recent) } : {}), ...(a.summarize !== undefined ? { summarize: !!a.summarize } : {}) }),
    { destructive: true, describe: 'change the chat history policy' });

  // ---------- connection, settings, reach it from a phone ----------
  R('connection.status', async () => {
    const c = app.connection(); const link = app.node ? app.node.status() : null;
    return { core: c.core, name: c.name || null, connected: link ? !!link.connected : c.connected, lastError: link ? link.lastError || null : null, apiKey: !!c.apiKey };
  }, { describe: 'the Teknik Core this computer runs models for, and whether it is connected' });
  R('settings.get', async () => ({ ...app.coreSettings(), tools: true, workspace: app.workspace }), { describe: 'settings of this computer (tokens shown masked)' });
  R('settings.set', async (a) => {
    const saved = ['name', 'hfToken', 'coreApiKey', 'publicUrl'].filter((k) => (k === 'name' ? typeof a.name === 'string' && a.name.trim() : a[k] !== undefined));
    if (!saved.length) throw new Error('nothing to change (name, hfToken, coreApiKey, publicUrl)');
    app.setCoreSettings(a);
    return { saved };
  }, { destructive: true, describe: 'change the name, Hugging Face token, Teknik API key or your own address from outside' });
  R('remote.status', async () => app.remoteAccess(), { describe: 'how to reach this Core from a phone' });

  // ---------- voice and images ----------
  R('extras.get', async () => e().extrasState(), { describe: 'which extras are installed (voice, images and the image model), and which parts this computer can run' });
  R('extras.set', async (a) => {
    const want = { voice: !!a.voice, images: !!a.images, imageModel: a.imageModel === 'chroma' ? 'chroma' : 'zimage' };
    const job = admin.startJob('extras.set', async () => e().installExtras(want));
    return { job: { id: job.id, status: job.status }, extras: want };
  }, { destructive: true, describe: 'turn voice or images on (downloads what is missing; files already on this computer are used)' });

  return { list, run, ops };
}

module.exports = { createAdminOps };
