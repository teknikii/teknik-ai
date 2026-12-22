'use strict';
// Control API for the dashboard window and the tray (127.0.0.1 only, every call needs the per-run token).
const http = require('http');
const crypto = require('crypto');
const catalog = require('./engine/catalog');

function createControl(app) {
  const token = crypto.randomBytes(24).toString('base64url');
  const clients = new Set();
  const broadcast = (event, data) => { const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(line); };
  app.engine.on('state', (s) => broadcast('state', s));
  app.engine.on('progress', (p) => broadcast('progress', p));
  app.engine.on('log', (l) => broadcast('log', l));
  app.engine.on('models', () => broadcast('models', {}));
  app.on('changed', () => broadcast('changed', {}));

  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  async function body(req) { const ch = []; for await (const c of req) ch.push(c); try { return JSON.parse(Buffer.concat(ch).toString() || '{}'); } catch { return {}; } }

  const routes = [
    ['GET', /^\/state$/, async () => app.snapshot()],
    ['GET', /^\/models$/, async () => {
      const inst = new Set(app.engine.installed()); const roles = app.engine.roles();
      const dl = (id) => { const d = app.engine.downloads.get(id); return d ? { done: d.done, total: d.total, bps: d.bps } : null; };
      // Chips show what is explicitly assigned; `roles` is the effective routing (Main answers empty roles).
      const assigned = app.engine.store.roles();
      const roleOf = (id) => Object.keys(assigned).filter((k) => assigned[k] === id);
      // Recommended (curated) list, then every model in the registry (incl. any Hugging Face model you added).
      const fit = require('../../packages/hf-models/fit'); const hw = app.fitHw ? app.fitHw() : app.hw;
      const data = catalog.CATALOG.map((m) => {
        const p = catalog.plan(m, app.hw); const f = fit.fitCurated(m.id, hw);
        let found = null; if (!inst.has(m.id)) { try { found = app.engine.foundOnDisk(require('../../packages/hf-models/store').curatedChoice(m)); } catch { found = null; } }
        return { id: m.id, name: m.name, blurb: m.blurb, vision: !!m.vision, size: catalog.totalBytes(m), fits: f.fit, fitLabel: f.label, runs: p.label, loaded: f.loaded, curated: true, found,
          installed: inst.has(m.id), default: roles.main === m.id, roles: roleOf(m.id), downloading: dl(m.id), measured: (app.engine.entry(m.id) || {}).measured || null };
      });
      const entryFit = (e) => { try { return fit.fitFor(app.engine.store.descOf(e), hw); } catch { return null; } };
      const yours = app.engine.storeList().filter((e) => !catalog.byId(e.id)).map((e) => ({ id: e.id, name: e.name, repo: e.repo, quant: e.quant, vision: !!e.mmproj, size: e.size,
        ...(() => { const f = entryFit(e); return f ? { fits: f.fit, fitLabel: f.label, loaded: f.loaded } : { fits: e.tuning.fit || '', fitLabel: e.tuning.fitLabel || '' }; })(), runs: e.tuning.fitLabel || '', labels: e.labels || null, installed: e.present, default: roles.main === e.id, roles: roleOf(e.id), downloading: dl(e.id), tuning: e.tuning, measured: e.measured || null }));
      const tuning = Object.fromEntries(app.engine.storeList().map((e) => [e.id, e.tuning]));
      return { data, yours, roles, assigned, tuning, recommended: catalog.recommend(hw), memory: app.memorySummary ? app.memorySummary(hw) : null };
    }],
    ['GET', /^\/hf\/search$/, async (m, b, url) => {
      const hf = require('../../packages/hf-models'); const token = app.settings.get().hfToken;
      return url.searchParams.get('uncensored') === '1' ? hf.searchUncensored({ token }) : hf.search(url.searchParams.get('q') || '', { next: url.searchParams.get('next') || null, token });
    }],
    ['GET', /^\/hf\/repo$/, async (m, b, url) => require('../../packages/hf-models').describeRepo(String(url.searchParams.get('id') || ''), app.hw, { token: app.settings.get().hfToken })],
    ['POST', /^\/hf\/add$/, async (m, b) => ({ id: await app.engine.addFromHf(b) })],
    // Any Hugging Face link: what it points at, every quantization with its fit (from the GGUF header). Download with POST /hf/add {ref, quant?, role?}.
    ['POST', /^\/hf\/link$/, async (m, b) => require('../../packages/hf-models').resolveLink(String(b.ref || ''), app.hw, { token: app.settings.get().hfToken })],
    ['POST', /^\/hf\/token$/, async (m, b) => { app.settings.patch({ hfToken: b.token ? String(b.token).trim() : null }); return { ok: true, saved: !!b.token }; }],
    ['POST', /^\/models\/([\w.-]+)\/role$/, async (m, b) => { if (!app.engine.isInstalled(m[1])) throw Object.assign(new Error('download it first'), { status: 400 }); return { roles: await app.engine.setRole(m[1], b.role) }; }],
    ['PATCH', /^\/models\/([\w.-]+)$/, async (m, b) => ({ model: await app.engine.editModel(m[1], { name: b.name, tuning: b.tuning || {} }) })],
    ['POST', /^\/models\/([\w.-]+)\/download$/, async (m) => { app.engine.downloadModel(m[1]).catch(() => {}); return { started: true }; }],
    ['POST', /^\/models\/([\w.-]+)\/cancel$/, async (m) => { app.engine.cancelDownload(m[1]); return { ok: true }; }],
    ['DELETE', /^\/models\/([\w.-]+)$/, async (m) => { await app.engine.deleteModel(m[1]); return { deleted: true }; }],
    ['POST', /^\/models\/([\w.-]+)\/default$/, async (m) => { if (!app.engine.isInstalled(m[1])) throw Object.assign(new Error('download it first'), { status: 400 }); app.settings.patch({ defaultModel: m[1] }); await app.engine.setRole(m[1], 'main'); return { ok: true }; }],
    ['POST', /^\/engine\/(start|stop|restart)$/, async (m) => { await app.engine[m[1]](); return app.snapshot(); }],
    ['GET', /^\/logs$/, async () => ({ data: app.engine.logs })],
    ['POST', /^\/settings$/, async (m, b) => app.updateSettings(b)],
    // Stop Teknik Core (Android's Stop button: the runtime has no shell on stdin there). Answers first, then quits.
    ['POST', /^\/quit$/, async () => { if (typeof ctl.onQuit !== 'function') throw Object.assign(new Error('quit is not offered here'), { status: 404 }); setTimeout(() => ctl.onQuit(), 50); return { quitting: true }; }],
    ['POST', /^\/setup\/local$/, async () => app.setupLocal()],
    ['POST', /^\/setup\/attach$/, async (m, b) => app.setupAttach(b)],
    ['POST', /^\/attach\/disconnect$/, async () => app.disconnect()],
    ['POST', /^\/core\/password$/, async (m, b) => app.setPassword(b.password)],
    ['GET', /^\/open$/, async () => ({ url: await app.openUrl() })],
    // Shared dashboard ops (packages/core-ops ACTIONS `local`): Memory, Context, history policy, connection, health, settings.
    ['GET', /^\/memory$/, async (m, b, url) => { const c = await app.coreApi(); return url.searchParams.get('view') === 'overview' ? c.memoryOverview() : { memories: await c.memories({ q: url.searchParams.get('q') || '' }) }; }],
    ['POST', /^\/memory$/, async (m, b) => (await app.coreApi()).addMemory(String(b.text || ''))],
    ['PATCH', /^\/memory\/(\d+)$/, async (m, b) => (await app.coreApi()).editMemory(m[1], String(b.text || ''))],
    ['DELETE', /^\/memory\/(\d+)$/, async (m) => (await app.coreApi()).forgetMemory(m[1])],
    ['GET', /^\/context$/, async () => app.contextList()],
    ['POST', /^\/context$/, async (m, b) => app.contextSet(b)],
    ['GET', /^\/history-policy$/, async () => (await app.coreApi()).history()],
    ['POST', /^\/history-policy$/, async (m, b) => (await app.coreApi()).setHistory({ ...(b.recent !== undefined ? { recent: Number(b.recent) } : {}), ...(b.summarize !== undefined ? { summarize: !!b.summarize } : {}) })],
    ['GET', /^\/connection$/, async () => app.connection()],
    ['GET', /^\/remote$/, async () => app.remoteAccess()],
    // Phone link (contracts section 46): This computer shows the code; Teknik Core on this computer does the rest.
    ['GET', /^\/phone-link$/, async () => { const p = await app.phoneLink(); return p.mod.status(p.uid); }],
    // A phone's switch, "Let other devices use this phone's AI" (contracts 47.5): here only, never on Core's own API.
    ['PUT', /^\/phone-link\/serving$/, async (m, b) => { if (typeof (b && b.on) !== 'boolean') throw Object.assign(new Error('on must be true or false'), { status: 400 }); return app.setLinkOthers(b.on); }],
    ['POST', /^\/phone-link\/offers$/, async () => { const p = await app.phoneLink(); return p.mod.createOffer(p.uid); }],
    ['GET', /^\/phone-link\/offers\/([\w-]+)$/, async (m) => { const p = await app.phoneLink(); return p.mod.offerStatus(p.uid, m[1]) || { status: 'expired' }; }],
    ['PUT', /^\/phone-link\/relay$/, async (m, b) => { const p = await app.phoneLink(); return { relay: await p.mod.setRelay(b.url || null) }; }],
    ['POST', /^\/phone-link\/asks\/([\w-]+)\/(allow|deny)$/, async (m) => { const p = await app.phoneLink(); return p.mod.decideAsk(p.uid, m[1], m[2] === 'allow'); }],
    ['DELETE', /^\/phone-link\/devices\/([\w-]+)$/, async (m) => { const p = await app.phoneLink(); if (!(await p.mod.unlink(p.uid, m[1]))) throw Object.assign(new Error('no such phone'), { status: 404 }); return { unlinked: true }; }],
    // Desktop control (contracts section 44): on, off, install the Linux tools, open a macOS pane, check again.
    // Turning it on exists only here (this computer); Teknik Core can only turn it off.
    ['GET', /^\/computer-use$/, async (m, b, url) => app.computerUse('status', { recheck: url.searchParams.get('recheck') === '1' })],
    ['POST', /^\/computer-use$/, async (m, b) => app.computerUse(b.on === true ? 'on' : b.on === false ? 'off' : String(b.action || ''), b)],
    ['GET', /^\/health$/, async () => app.health()],
    ['GET', /^\/core-settings$/, async () => app.coreSettings()],
    ['POST', /^\/core-settings$/, async (m, b) => app.setCoreSettings(b)],
    // First run: the same choices as the installer picker; nothing downloads until /setup/apply (review step).
    ['GET', /^\/setup\/plan$/, async () => app.setupPlan()],
    // A model that fits easily in place of one that is too big; and starting over (models, optionally conversations).
    ['POST', /^\/models\/use-smaller$/, async () => app.useSmaller()],
    ['GET', /^\/reset$/, async () => app.resetPlan()],
    ['POST', /^\/reset$/, async (m, b) => app.reset({ conversations: b.conversations === true })],
    ['GET', /^\/memory-budget$/, async () => app.memorySummary()],
    ['POST', /^\/setup\/apply$/, async (m, b) => app.setupApply(b)],
    // Models already on this computer, and where models live.
    ['POST', /^\/models\/rescan$/, async () => app.engine.rescan()],
    ['GET', /^\/folders$/, async () => ({ modelsDir: app.engine.modelsDir, folders: app.engine.folders() })],
    ['POST', /^\/folders\/add$/, async (m, b) => app.engine.addFolder(b.path)],
    ['POST', /^\/folders\/remove$/, async (m, b) => app.engine.removeFolder(b.path)],
    ['POST', /^\/folders\/primary$/, async (m, b) => app.engine.setModelsDir(b.path)],
    // Shared folders: what the Teknik app may open on this computer besides the workspace (contracts section 34).
    ['GET', /^\/shared-folders$/, async () => app.sharedFolders()],
    ['POST', /^\/shared-folders\/add$/, async (m, b) => app.addSharedFolder(b)],
    ['POST', /^\/shared-folders\/remove$/, async (m, b) => app.removeSharedFolder(b)],
    // Voice and Images, now or later (Models page).
    ['GET', /^\/extras$/, async () => app.engine.extrasState()],
    ['POST', /^\/extras$/, async (m, b) => { app.engine.installExtras(b).catch((e) => app.engine.log(`extras: ${e.message}`)); return { started: true, extras: { voice: !!b.voice, speech: b.speech === undefined ? !!b.voice : !!b.speech, images: !!b.images, imageModel: b.imageModel || 'zimage' } }; }],
  ];

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'x-teknik-control, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    // Chromium's Private Network Access: a page that is not on this device's own address (the Android app's page is
    // http://tauri.localhost, served by the app) asks first before it may call 127.0.0.1. Every call still needs the token.
    if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('access-control-allow-private-network', 'true');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://x');
    const given = req.headers['x-teknik-control'] || url.searchParams.get('token') || '';
    if (given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return send(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`event: state\ndata: ${JSON.stringify(app.engine.state)}\n\n`);
      clients.add(res); req.on('close', () => clients.delete(res));
      return;
    }
    for (const [method, re, fn] of routes) {
      const m = url.pathname.match(re);
      if (!m || method !== req.method) continue;
      try { return send(res, 200, await fn(m, req.method === 'GET' || req.method === 'DELETE' ? {} : await body(req), url)); }
      catch (e) { app.engine.log(`error: ${e.message}`); return send(res, e.status || 500, { error: e.message }); }
    }
    send(res, 404, { error: 'not found' });
  });
  const ctl = { server, token, routes, onQuit: null, async listen(port = 0) { await new Promise((r) => server.listen(port, '127.0.0.1', r)); return server.address().port; } };
  return ctl;
}

module.exports = { createControl };
