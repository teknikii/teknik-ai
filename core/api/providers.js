'use strict';
// /api/providers: bring-your-own AI for Core. Keys are write-only (encrypted at rest, only the last 4 shown).
const providers = require('../providers');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

function register(router) {
  router.add('GET', '/api/providers', async (req, res) => {
    const P = await providers.lib();
    json(res, 200, { data: await providers.list(req.user.userId), presets: P.PRESETS.map(({ help, ...p }) => ({ ...p, help: help ? help.replace(/\{ORIGIN\}/g, 'your Teknik Core') : help })) });
  });
  router.add('POST', '/api/providers', async (req, res) => {
    const p = await providers.create(req.user.userId, await readJson(req));
    audit.event(req, 'provider.add', `provider:${p.id}`, { name: p.name, kind: p.kind });
    json(res, 201, p);
  });
  // Test before saving ({kind, base_url, api_key}) or test a saved one ({id}, optionally with a new api_key).
  router.add('POST', '/api/providers/test', async (req, res) => {
    const b = await readJson(req);
    let p;
    if (b.id) {
      p = await providers.runtime(req.user.userId, b.id);
      if (!p) return error(res, 404, 'provider not found', 'not_found');
      if (typeof b.api_key === 'string' && b.api_key) p.apiKey = b.api_key;
      if (b.base_url) p.baseUrl = String(b.base_url);
    } else {
      p = { kind: b.kind === 'anthropic' ? 'anthropic' : 'openai', baseUrl: String(b.base_url || ''), apiKey: String(b.api_key || ''), name: String(b.name || 'Provider') };
    }
    if (!/^https?:\/\//.test(p.baseUrl)) return error(res, 400, 'base_url must be an http(s) URL', 'invalid_request');
    json(res, 200, await providers.testConnection(p));
  });
  router.add('GET', '/api/providers/:id', async (req, res, { id }) => {
    const p = await providers.get(req.user.userId, id);
    if (!p) return error(res, 404, 'provider not found', 'not_found');
    json(res, 200, p);
  });
  router.add('PATCH', '/api/providers/:id', async (req, res, { id }) => {
    const b = await readJson(req); const p = await providers.update(req.user.userId, id, b);
    if (!p) return error(res, 404, 'provider not found', 'not_found');
    audit.event(req, 'provider.update', `provider:${id}`, { fields: Object.keys(b) });
    json(res, 200, p);
  });
  router.add('DELETE', '/api/providers/:id', async (req, res, { id }) => {
    if (!(await providers.remove(req.user.userId, id))) return error(res, 404, 'provider not found', 'not_found');
    audit.event(req, 'provider.remove', `provider:${id}`);
    json(res, 200, { deleted: true });
  });
  router.add('POST', '/api/providers/:id/models', async (req, res, { id }) => {
    const t = await providers.refreshModels(req.user.userId, id);
    if (!t) return error(res, 404, 'provider not found', 'not_found');
    json(res, t.ok ? 200 : 502, t);
  });
}

module.exports = { register };
