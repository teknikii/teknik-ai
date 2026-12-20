'use strict';
// Shared ops behind the Teknik Core dashboard (the full-screen `teknik-core` and the desktop app): memory,
// context and chat history, the link to the Core, settings, models folders and the voice/image extras.
// Every op is also reachable from the CLI (`teknik-core ops run <op>`) and from Teknik Core over the node link.
const fs = require('fs');
const path = require('path');
const common = require('./common');
const admin = require('./admin');

const R = admin.registerOp;
const core = () => { const c = common.readConfig(); return common.requireCoreOps('client').coreClient({ url: c.core, key: c.coreApiKey }); };
const mask = (v) => (v ? `${String(v).slice(0, 6)}...${String(v).slice(-4)}` : null);

// ---------- Memory (lives in the Core) ----------
R('memory.list', async (a) => (a.view === 'overview' ? core().memoryOverview() : { memories: await core().memories({ q: a.q }) }),
  { describe: 'memories (q searches; view=overview adds project instructions and Crew notes)' });
R('memory.add', async (a) => core().addMemory(String(a.text || '')), { describe: 'remember something' });
R('memory.edit', async (a) => core().editMemory(a.id, String(a.text || '')), { destructive: true, describe: 'change a memory' });
R('memory.forget', async (a) => core().forgetMemory(a.id), { destructive: true, describe: 'forget a memory' });

// ---------- Context: per model ctx, KV cache, flash attention, GPU memory estimate ----------
R('context.get', async (a, c) => {
  const hw = common.hardware();
  const list = c.store.list().filter((e) => e.present);
  return { models: list.map((e) => ({ ...c.store.contextOf(e, hw, a.preview && a.preview.id === e.id ? a.preview : {}), roles: e.roles })), vram: hw.vramBytes, kvTypes: ['f16', 'q8_0', 'q4_0'], flashAttn: ['auto', 'on', 'off'] };
}, { describe: 'context, KV cache type and flash attention per model, with the GPU memory each needs (preview:{id, ctx, kvCache} to try values)' });
R('context.set', async (a, c) => {
  const tuning = {};
  if (a.ctx !== undefined) tuning.ctx = Number(a.ctx);
  if (a.kvCache !== undefined) tuning.kvCache = a.kvCache;
  if (a.flashAttn !== undefined) tuning.flashAttn = a.flashAttn;
  const e = c.store.edit(String(a.id), { tuning });
  // A safe restart: the model server comes back with the new values, or the old config is put back.
  const held = c.store.list().find((x) => x.id === e.id).roles.length;
  let restarted = false;
  if (held && a.apply !== false) { const r = await c.apply(); restarted = !!(r && r.restarted); }
  return { model: c.store.contextOf(c.store.get(e.id), common.hardware()), restarted };
}, { destructive: true, describe: 'change context, KV cache (f16, q8_0, q4_0) or flash attention (auto, on, off) and restart safely' });
R('history.get', async () => core().history(), { describe: 'chat history policy: recent messages sent word for word, summarize older ones' });
R('history.set', async (a) => core().setHistory({ ...(a.recent !== undefined ? { recent: Number(a.recent) } : {}), ...(a.summarize !== undefined ? { summarize: !!a.summarize } : {}) }),
  { destructive: true, describe: 'change the chat history policy' });

// ---------- Connections ----------
R('connection.status', async () => {
  const cfg = common.readConfig(); const st = await require('./lifecycle').status().catch(() => null);
  return { core: cfg.core || null, name: cfg.name || null, connected: st && st.core ? st.core.connected : null, lastError: st && st.core ? st.core.lastError || null : null, apiKey: !!cfg.coreApiKey };
}, { describe: 'the Teknik Core this computer runs models for, and whether it is connected' });

// ---------- Settings (engine.json, secrets shown masked) ----------
R('settings.get', async () => {
  const c = common.readConfig();
  return { name: c.name || null, core: c.core || null, modelsDir: common.paths().models, modelFolders: c.modelFolders || [], hfToken: mask(c.hfToken), coreApiKey: mask(c.coreApiKey), tools: c.tools !== false, workspace: c.workspace || null };
}, { describe: 'settings of this computer (tokens shown masked)' });
R('settings.set', async (a) => {
  const patch = {};
  if (typeof a.name === 'string' && a.name.trim()) patch.name = a.name.trim().slice(0, 60);
  if (a.hfToken !== undefined) patch.hfToken = a.hfToken ? String(a.hfToken).trim() : null;
  if (a.coreApiKey !== undefined) patch.coreApiKey = a.coreApiKey ? String(a.coreApiKey).trim() : null;
  if (!Object.keys(patch).length) throw new Error('nothing to change (name, hfToken, coreApiKey)');
  common.writeConfig(patch);
  return { saved: Object.keys(patch) };
}, { destructive: true, describe: 'change the name, Hugging Face token or Teknik API key' });

// ---------- Models folders ----------
R('models.folders', async (a, c) => {
  const cfg = common.readConfig(); const primary = path.resolve(common.paths().models);
  const folders = new Set((cfg.modelFolders || []).map((x) => path.resolve(x)));
  if (a.action === 'add' || a.action === 'remove' || a.action === 'primary') {
    if (a.confirm !== true) throw Object.assign(new Error('models.folders changes things: send confirm:true'), { code: 'confirm' });
    const d = path.resolve(String(a.path || '').replace(/^~/, require('os').homedir()));
    if (a.action === 'add') { if (!fs.existsSync(d)) throw new Error('that folder does not exist'); folders.add(d); }
    if (a.action === 'remove') { if (d === primary) throw new Error('that is where new models go; pick another models folder first'); folders.delete(d); }
    if (a.action === 'primary') { fs.mkdirSync(d, { recursive: true }); folders.add(primary); folders.delete(d); common.writeConfig({ modelsDir: d }); }
    common.writeConfig({ modelFolders: [...folders] });
  }
  const st = common.store(); const adopted = a.action === 'add' || a.action === 'primary' ? st.rescan() : [];
  return { modelsDir: path.resolve(common.paths().models), folders: st.folders().map((d) => { let free = null; try { const s = fs.statfsSync(d); free = s.bavail * s.bsize; } catch { /* unknown */ } return { path: d, primary: d === path.resolve(common.paths().models), added: folders.has(d), free }; }), adopted };
}, { describe: 'models folders: list, or action add|remove|primary with a path (new downloads go to the primary one)' });

// ---------- Voice and Images ----------
R('extras.get', async () => {
  const ex = common.requireHf('extras'); const p = common.paths();
  const inst = common.installedExtras(p);
  return { installed: inst, sizes: { voice: ex.VOICE.size, zimage: ex.IMAGE_MODELS.zimage.size, chroma: ex.IMAGE_MODELS.chroma.size } };
}, { describe: 'which extras are installed (voice, images and the image model)' });
R('extras.set', async (a) => {
  const ex = common.requireHf('extras'); const p = common.paths(); const update = require('./update');
  const want = { voice: !!a.voice, images: !!a.images, imageModel: a.imageModel === 'chroma' ? 'chroma' : 'zimage' };
  const { knownFolders } = common.requireHf('folders');
  const folders = [p.models, ...knownFolders({ extra: common.readConfig().modelFolders || [] })];
  const job = admin.startJob('extras.set', async (progress) => {
    if (want.voice && !update.COMPONENTS['whisper.cpp'].installed()) await update.updateComponent('whisper.cpp', { onProgress: progress, force: true, apply: async () => null });
    if (want.images && !update.COMPONENTS['stable-diffusion.cpp'].installed()) await update.updateComponent('stable-diffusion.cpp', { onProgress: progress, force: true, apply: async () => null });
    const { download } = common.requireHf('download');
    for (const f of ex.plan(want, folders).filter((x) => !x.have)) {
      await download(`${common.requireHf().HF}/${f.repo}/resolve/main/${f.path}?download=true`, path.join(p.models, f.dest), { size: f.size, token: common.readConfig().hfToken, onProgress: progress });
    }
    writeExtrasConfig(want);
    return common.applyConfig();
  });
  return { job: { id: job.id, status: job.status }, extras: want };
}, { destructive: true, describe: 'turn voice or images on (downloads what is missing; files already on this computer are used)' });

// The llama-swap extras (voice and image servers) from what is installed now.
function writeExtrasConfig(want) {
  const ex = common.requireHf('extras'); const p = common.paths(); const update = require('./update');
  const { knownFolders } = common.requireHf('folders');
  const inst = ex.installed([p.models, ...knownFolders({ extra: common.readConfig().modelFolders || [] })]);
  const sd = common.findFile(path.join(p.home, 'sd'), 'sd-server'); const whisper = common.findFile(path.join(p.home, 'whisper'), 'whisper-server');
  const tts = fs.existsSync(path.join(p.home, 'tts', 'teknik-tts.js')) && fs.existsSync(path.join(p.home, 'tts', 'node_modules', 'kokoro-js')) ? path.join(p.home, 'tts', 'teknik-tts.js') : null;
  const e = ex.swapEntries(want, { sd, whisper, tts, node: process.execPath, models: p.models, threads: Math.max(1, Math.floor(require('os').cpus().length / 2)) }, inst.files);
  fs.mkdirSync(path.dirname(p.extrasYaml), { recursive: true });
  fs.writeFileSync(p.extrasYaml, e.yaml ? `${e.yaml}\n` : '');
  fs.writeFileSync(p.extrasJson, JSON.stringify({ gpu: e.gpu, cpu: e.cpu }));
  void update;
}

module.exports = { writeExtrasConfig };
