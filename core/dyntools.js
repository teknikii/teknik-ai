'use strict';
// Tools that come from the owner's setup instead of the code: MCP servers and plugins.
// Names: mcp__<server>__<tool> and plugin__<plugin>__<tool> (OpenAI allows [a-zA-Z0-9_-]{1,64}).
// Approval: every MCP tool asks first unless the owner marked it auto; plugin tools ask first
// unless the manifest marks them read_only or the owner marked them auto.
const db = require('./db');
const nodes = require('./nodes');
const mcp = require('./mcp/manager');
const plugins = require('./plugins');

const safe = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_');
function toolName(kind, owner, tool) {
  const name = `${kind}__${safe(owner)}__${safe(tool)}`;
  return name.length <= 64 ? name : `${name.slice(0, 55)}_${require('crypto').createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
}

function cleanSchema(s) {
  if (!s || typeof s !== 'object' || s.type !== 'object') return { type: 'object', properties: (s && s.properties) || {} };
  return s;
}

// Everything the model can use right now for this user. Returns [{name, description, parameters, needsApproval, source, run}]
async function forUser(userId) {
  const out = [];
  const servers = await db.query('SELECT * FROM mcp_servers WHERE user_id = $1 AND enabled', [userId]);
  const pcOnline = !!nodes.pickMcpNode(userId); // only this user's own computers
  for (const row of servers.rows) {
    if (row.transport === 'stdio' && !pcOnline) continue;
    let r = row;
    if (!r.refreshed_at) r = (await Promise.race([mcp.refresh(userId, row.id), new Promise((res) => setTimeout(() => res(row), 8000))])) || row;
    const ts = r.tool_settings || {};
    for (const t of r.tools_cache || []) {
      const st = ts[t.name] || {};
      if (st.enabled === false) continue;
      out.push({
        name: toolName('mcp', r.slug, t.name), source: { kind: 'mcp', server: r.name, tool: t.name },
        description: `${t.description || t.name} (MCP server: ${r.name})`.slice(0, 1024),
        parameters: cleanSchema(t.input_schema), needsApproval: !st.auto, readOnly: !!((t.annotations && t.annotations.readOnlyHint) || t.read_only),
        run: (args) => mcp.callTool(userId, r, t.name, args),
      });
    }
  }
  const pl = await db.query('SELECT * FROM plugins WHERE user_id = $1 AND enabled', [userId]);
  for (const row of pl.rows) {
    const ts = row.tool_settings || {};
    for (const t of row.manifest.tools || []) {
      const st = ts[t.name] || {};
      if (st.enabled === false) continue;
      out.push({
        name: toolName('plugin', row.slug, t.name), source: { kind: 'plugin', plugin: row.name, tool: t.name },
        description: `${t.description || t.name} (plugin: ${row.name})`.slice(0, 1024),
        parameters: cleanSchema(t.parameters), needsApproval: !(t.read_only || st.auto), readOnly: !!t.read_only,
        run: (args) => plugins.runTool(row, t, args),
      });
    }
  }
  // Email + calendar tools from connected accounts (Phase 11, core/connectors/tools.js).
  out.push(...await require('./connectors/tools').forUser(userId).catch((e) => { console.error('[dyntools] connectors', e.message); return []; }));
  return out;
}

module.exports = { forUser, toolName };
