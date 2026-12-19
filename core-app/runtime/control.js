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
      const inst = new Set(app.engine.installed()); const roles = app.engine.roles(); const s = app.settings.get();
      return { data: catalog.CATALOG.map((m) => {
        const p = catalog.plan(m, app.hw); const d = app.engine.downloads.get(m.id);
        return { id: m.id, name: m.name, blurb: m.blurb, vision: !!m.vision, size: catalog.totalBytes(m), fits: p.fits, fitLabel: p.label,
          installed: inst.has(m.id), default: s.defaultModel === m.id, roles: Object.keys(roles).filter((k) => roles[k] === m.id),
          downloading: d ? { done: d.done, total: d.total, bps: d.bps } : null };
      }), recommended: catalog.recommend(app.hw) };
    }],
    ['POST', /^\/models\/([\w.-]+)\/download$/, async (m) => { app.engine.downloadModel(m[1]).catch(() => {}); return { started: true }; }],
    ['POST', /^\/models\/([\w.-]+)\/cancel$/, async (m) => { app.engine.cancelDownload(m[1]); return { ok: true }; }],
    ['DELETE', /^\/models\/([\w.-]+)$/, async (m) => { await app.engine.deleteModel(m[1]); return { deleted: true }; }],
    ['POST', /^\/models\/([\w.-]+)\/default$/, async (m) => { if (!app.engine.isInstalled(m[1])) throw Object.assign(new Error('download it first'), { status: 400 }); app.settings.patch({ defaultModel: m[1] }); if (app.engine.state.status === 'running') await app.engine.restart(); return { ok: true }; }],
    ['POST', /^\/engine\/(start|stop|restart)$/, async (m) => { await app.engine[m[1]](); return app.snapshot(); }],
    ['GET', /^\/logs$/, async () => ({ data: app.engine.logs })],
    ['POST', /^\/settings$/, async (m, b) => app.updateSettings(b)],
    ['POST', /^\/setup\/local$/, async () => app.setupLocal()],
    ['POST', /^\/setup\/attach$/, async (m, b) => app.setupAttach(b)],
    ['POST', /^\/attach\/disconnect$/, async () => app.disconnect()],
    ['POST', /^\/core\/password$/, async (m, b) => app.setPassword(b.password)],
    ['GET', /^\/open$/, async () => ({ url: await app.openUrl() })],
  ];

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'x-teknik-control, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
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
      try { return send(res, 200, await fn(m, req.method === 'GET' || req.method === 'DELETE' ? {} : await body(req))); }
      catch (e) { app.engine.log(`error: ${e.message}`); return send(res, e.status || 500, { error: e.message }); }
    }
    send(res, 404, { error: 'not found' });
  });
  return { server, token, async listen(port = 0) { await new Promise((r) => server.listen(port, '127.0.0.1', r)); return server.address().port; } };
}

module.exports = { createControl };
