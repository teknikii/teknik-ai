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
  await measureLoaded(c.store, hw).catch(() => null);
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
  return { name: c.name || null, core: c.core || null, publicUrl: c.publicUrl || null, modelsDir: common.paths().models, modelFolders: c.modelFolders || [], hfToken: mask(c.hfToken), coreApiKey: mask(c.coreApiKey), tools: c.tools !== false, workspace: c.workspace || null };
}, { describe: 'settings of this computer (tokens shown masked)' });
R('settings.set', async (a) => {
  const patch = {};
  if (typeof a.name === 'string' && a.name.trim()) patch.name = a.name.trim().slice(0, 60);
  if (a.hfToken !== undefined) patch.hfToken = a.hfToken ? String(a.hfToken).trim() : null;
  if (a.coreApiKey !== undefined) patch.coreApiKey = a.coreApiKey ? String(a.coreApiKey).trim() : null;
  if (a.publicUrl !== undefined) {
    const u = require('./remote').cleanUrl(a.publicUrl);
    if (a.publicUrl && !u) throw new Error('that is not a web address (it starts with http:// or https://)');
    patch.publicUrl = u || null;
  }
  if (!Object.keys(patch).length) throw new Error('nothing to change (name, hfToken, coreApiKey, publicUrl)');
  common.writeConfig(patch);
  return { saved: Object.keys(patch) };
}, { destructive: true, describe: 'change the name, Hugging Face token, Teknik API key or your own address from outside' });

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

// GPU memory the loaded models really use (llama-server processes found by their model file; the model server
// runs under the service manager, so every process is looked at). Saved in the store: the Context numbers and
// automatic tuning use it from then on.
async function measureLoaded(st, hw) {
  if (!hw.vramBytes) return {};
  let gm; try { gm = common.requireHf('gpumem'); } catch { return {}; }
  const models = st.list().filter((e) => e.present).map((e) => { try { return { id: e.id, file: st.paths(e).model }; } catch { return null; } }).filter(Boolean);
  const nvidia = /nvidia|geforce|rtx|gtx|quadro|tesla/i.test(String(hw.gpu || ''));
  const got = await gm.measureModels({ models, rootPid: null, hw: { gpu: { vendor: nvidia ? 'nvidia' : 'other' }, backend: nvidia ? 'cuda' : 'vulkan' } });
  for (const [id, m] of Object.entries(got)) st.setMeasured(id, m, hw);
  return got;
}

// ---------- Reach it from a phone ----------
// A computer that joined a Teknik Core: the phone uses that Core's address. Otherwise the user's own address (VPN,
// tunnel or reverse proxy) when they typed one. Tailscale on this computer is reported as one of the options.
R('remote.status', async () => {
  const remote = require('./remote'); const c = common.readConfig();
  const ts = await remote.tailscaleStatus();
  const core = c.core ? String(c.core).replace(/^ws(s?):/, 'http$1:').replace(/\/node\/connect$/, '') : null;
  const own = remote.cleanUrl(c.publicUrl) || null;
  const url = core || own;
  const steps = core ? [`Your phone uses the Teknik Core this computer joined: open ${core} in its browser and sign in.`]
    : own ? [`Your phone uses your address: open ${own} in its browser and sign in.`]
      : ['This computer has not joined a Teknik Core. To use it from a phone, join one (teknik-core pair <code> --core https://your-core), or reach it through a VPN, a tunnel or your own reverse proxy and save that address in Settings.'];
  if (ts.installed && !ts.running) steps.push('Tailscale is installed on this computer but not connected: run `tailscale up` if you want to use it.');
  return { mode: core ? 'joined' : 'standalone', core, publicUrl: own, tailscale: ts, url, steps, options: remote.options(ts, 47322), ready: !!url };
}, { describe: 'how to reach this Core from a phone: the joined Core, your own address, or a VPN such as Tailscale' });

// ---------- Voice and Images ----------
R('extras.get', async () => {
  const ex = common.requireHf('extras'); const p = common.paths();
  const inst = common.installedExtras(p);
  const backend = common.readConfig().llamaBackend || 'vulkan';
  const available = ex.availability ? ex.availability(process.platform, process.env.TEKNIK_FAKE_ARCH || require('os').arch(), backend) : null;
  return { installed: inst, available, sizes: { voice: ex.VOICE.size, zimage: ex.IMAGE_MODELS.zimage.size, chroma: ex.IMAGE_MODELS.chroma.size } };
}, { describe: 'which extras are installed (voice, images and the image model), and which parts this computer can run' });
R('extras.set', async (a) => {
  const ex = common.requireHf('extras'); const p = common.paths(); const update = require('./update');
  const want = { voice: !!a.voice, images: !!a.images, imageModel: a.imageModel === 'chroma' ? 'chroma' : 'zimage' };
  const { knownFolders } = common.requireHf('folders');
  const folders = [p.models, ...knownFolders({ extra: common.readConfig().modelFolders || [] })];
  const job = admin.startJob('extras.set', async (progress) => {
    // Parts with no build for this computer are skipped with the reason; the rest still installs.
    const av = ex.availability ? ex.availability(process.platform, process.env.TEKNIK_FAKE_ARCH || require('os').arch(), common.readConfig().llamaBackend || 'vulkan') : null;
    const skipped = [];
    if (want.voice && !update.COMPONENTS['whisper.cpp'].installed()) {
      if (av && !av.whisper.ok) skipped.push({ part: 'Speech to text', reason: av.whisper.reason });
      else await update.updateComponent('whisper.cpp', { onProgress: progress, force: true, apply: async () => null });
    }
    if (want.images && !update.COMPONENTS['stable-diffusion.cpp'].installed()) {
      if (av && !av.images.ok) skipped.push({ part: 'Images', reason: av.images.reason });
      else await update.updateComponent('stable-diffusion.cpp', { onProgress: progress, force: true, apply: async () => null });
    }
    const { download } = common.requireHf('download');
    const files = { voice: want.voice && !skipped.some((x) => x.part === 'Speech to text'), images: want.images && !skipped.some((x) => x.part === 'Images'), imageModel: want.imageModel };
    for (const f of ex.plan(files, folders).filter((x) => !x.have)) {
      await download(`${common.requireHf().HF}/${f.repo}/resolve/main/${f.path}?download=true`, path.join(p.models, f.dest), { size: f.size, token: common.readConfig().hfToken, onProgress: progress });
    }
    writeExtrasConfig(want);
    const r = await common.applyConfig();
    return skipped.length ? { ...(r || {}), skipped } : r;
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

module.exports = { writeExtrasConfig, measureLoaded };
