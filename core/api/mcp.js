'use strict';
// MCP servers and plugins: what extends Teknik without forking it.
const mcp = require('../mcp/manager');
const audit = require('../audit');
const plugins = require('../plugins');
const { json, error, readJson } = require('../http');

function register(router) {
  // ---- MCP servers ----
  router.add('GET', '/api/mcp/servers', async (req, res) => {
    json(res, 200, { data: (await mcp.list(req.user.userId)).map(mcp.view) });
  });
  router.add('POST', '/api/mcp/servers', async (req, res) => {
    const row = await mcp.create(req.user.userId, await readJson(req));
    audit.event(req, 'mcp.add', `mcp:${row.id}`, { name: row.name, kind: row.transport });
    const fresh = await mcp.refresh(req.user.userId, row.id); // connect once so the owner sees tools or the error right away
    json(res, 201, mcp.view(fresh || row));
  });
  router.add('GET', '/api/mcp/servers/:id', async (req, res, { id }) => {
    const row = await mcp.get(req.user.userId, id);
    if (!row) return error(res, 404, 'MCP server not found', 'not_found');
    json(res, 200, mcp.view(row));
  });
  router.add('PATCH', '/api/mcp/servers/:id', async (req, res, { id }) => {
    const b = await readJson(req); const row = await mcp.update(req.user.userId, id, b);
    if (!row) return error(res, 404, 'MCP server not found', 'not_found');
    audit.event(req, 'mcp.update', `mcp:${id}`, { fields: Object.keys(b) });
    json(res, 200, mcp.view(row));
  });
  router.add('DELETE', '/api/mcp/servers/:id', async (req, res, { id }) => {
    if (!(await mcp.remove(req.user.userId, id))) return error(res, 404, 'MCP server not found', 'not_found');
    audit.event(req, 'mcp.remove', `mcp:${id}`);
    json(res, 200, { deleted: true });
  });
  router.add('POST', '/api/mcp/servers/:id/refresh', async (req, res, { id }) => {
    const row = await mcp.refresh(req.user.userId, id);
    if (!row) return error(res, 404, 'MCP server not found', 'not_found');
    json(res, 200, mcp.view(row));
  });

  // ---- plugins ----
  router.add('GET', '/api/plugins/prompts', async (req, res) => json(res, 200, { data: await plugins.prompts(req.user.userId) }));
  router.add('GET', '/api/plugins', async (req, res) => {
    json(res, 200, { data: (await plugins.list(req.user.userId)).map(plugins.view) });
  });
  router.add('POST', '/api/plugins', async (req, res) => {
    const pl = await plugins.install(req.user.userId, await readJson(req)); audit.event(req, 'plugin.add', `plugin:${pl.id}`, { name: pl.name });
    json(res, 201, plugins.view(pl));
  });
  router.add('GET', '/api/plugins/:id', async (req, res, { id }) => {
    const row = await plugins.get(req.user.userId, id);
    if (!row) return error(res, 404, 'plugin not found', 'not_found');
    json(res, 200, plugins.view(row));
  });
  router.add('PATCH', '/api/plugins/:id', async (req, res, { id }) => {
    const b = await readJson(req); const row = await plugins.update(req.user.userId, id, b);
    if (!row) return error(res, 404, 'plugin not found', 'not_found');
    audit.event(req, 'plugin.update', `plugin:${id}`, { fields: Object.keys(b) });
    json(res, 200, plugins.view(row));
  });
  router.add('DELETE', '/api/plugins/:id', async (req, res, { id }) => {
    if (!(await plugins.remove(req.user.userId, id))) return error(res, 404, 'plugin not found', 'not_found');
    audit.event(req, 'plugin.remove', `plugin:${id}`);
    json(res, 200, { deleted: true });
  });
}

module.exports = { register };
