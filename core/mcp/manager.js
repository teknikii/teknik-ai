'use strict';
// MCP servers the owner connected: storage (secrets encrypted), live sessions, tool listing and calls.
const db = require('../db');
const secrets = require('../secrets');
const files = require('../files');
const { McpClient, HttpTransport, NodeStdioTransport } = require('./client');

const IDLE_MS = 10 * 60 * 1000;
const MAX_RESULT_CHARS = 100 * 1024;
const sessions = new Map(); // server id -> {client, lastUsed, promise}

function bad(msg, status = 400) { return Object.assign(new Error(msg), { status, type: 'invalid_request' }); }

function slugify(name) {
  return String(name || 'server').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'server';
}

async function uniqueSlug(userId, name, exceptId = 0) {
  const base = slugify(name);
  for (let i = 0; i < 100; i++) {
    const slug = i ? `${base.slice(0, 21)}-${i + 1}` : base;
    const r = await db.query('SELECT 1 FROM mcp_servers WHERE user_id = $1 AND slug = $2 AND id <> $3', [userId, slug, exceptId]);
    if (!r.rowCount) return slug;
  }
  throw bad('could not pick a short name for this server');
}

function cleanMap(obj, what) {
  if (obj === undefined || obj === null) return null;
  if (typeof obj !== 'object' || Array.isArray(obj)) throw bad(`${what} must be an object of name: value`);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(k)) throw bad(`bad ${what} name "${k}"`);
    out[k] = String(v ?? '').slice(0, 4000);
  }
  return out;
}

// Public shape: never secrets, only the names of headers/env vars.
function view(row) {
  const ts = row.tool_settings || {};
  return {
    id: Number(row.id), name: row.name, slug: row.slug, transport: row.transport, url: row.url,
    header_names: row.header_names || [], command: row.command, args: row.args || [], env_names: row.env_names || [],
    enabled: row.enabled, plugin_id: row.plugin_id ? Number(row.plugin_id) : null,
    tools: (row.tools_cache || []).map((t) => ({
      name: t.name, description: t.description || '', read_only: !!t.read_only,
      enabled: !(ts[t.name] && ts[t.name].enabled === false), auto: !!(ts[t.name] && ts[t.name].auto),
    })),
    last_error: row.last_error, refreshed_at: row.refreshed_at, connected: sessions.has(Number(row.id)),
  };
}

async function list(userId) {
  const r = await db.query('SELECT * FROM mcp_servers WHERE user_id = $1 ORDER BY id', [userId]);
  return r.rows;
}

async function get(userId, id) {
  const r = await db.query('SELECT * FROM mcp_servers WHERE id = $1 AND user_id = $2', [Number(id) || 0, userId]);
  return r.rows[0] || null;
}

function validate(b, partial, current = {}) {
  const out = {};
  if (!partial || 'name' in b) { out.name = String(b.name || '').trim().slice(0, 60); if (!out.name) throw bad('name required'); }
  const transport = 'transport' in b ? b.transport : current.transport;
  if (!['http', 'stdio'].includes(transport)) throw bad('transport must be "http" or "stdio"');
  out.transport = transport;
  if (transport === 'http') {
    if (!partial || 'url' in b) {
      let u; try { u = new URL(String(b.url || '')); } catch { throw bad('url must be a full http(s) address'); }
      if (!['http:', 'https:'].includes(u.protocol)) throw bad('url must be http or https');
      out.url = u.toString();
    }
    if ('headers' in b) out.headers = cleanMap(b.headers, 'header');
  } else {
    if (!partial || 'command' in b) { out.command = String(b.command || '').trim().slice(0, 500); if (!out.command) throw bad('command required for a stdio server'); }
    if ('args' in b) {
      if (!Array.isArray(b.args)) throw bad('args must be a list');
      out.args = b.args.slice(0, 64).map((a) => String(a).slice(0, 1000));
    }
    if ('env' in b) out.env = cleanMap(b.env, 'env');
  }
  if ('enabled' in b) out.enabled = !!b.enabled;
  return out;
}

async function create(userId, b, { pluginId = null } = {}) {
  const v = validate(b || {}, false);
  const slug = await uniqueSlug(userId, b.slug || v.name);
  const r = await db.query(
    `INSERT INTO mcp_servers (user_id, plugin_id, name, slug, transport, url, headers_enc, header_names, command, args, env_enc, env_names, enabled)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [userId, pluginId, v.name, slug, v.transport, v.url || null,
      v.headers ? secrets.encrypt(JSON.stringify(v.headers)) : null, JSON.stringify(Object.keys(v.headers || {})),
      v.command || null, JSON.stringify(v.args || []),
      v.env ? secrets.encrypt(JSON.stringify(v.env)) : null, JSON.stringify(Object.keys(v.env || {})), v.enabled ?? true]);
  return r.rows[0];
}

async function update(userId, id, b) {
  const cur = await get(userId, id);
  if (!cur) return null;
  const v = validate(b || {}, true, cur);
  const sets = []; const vals = [cur.id];
  const set = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
  if ('name' in v) { set('name', v.name); }
  set('transport', v.transport);
  if ('url' in v) set('url', v.url);
  if ('headers' in v) { set('headers_enc', v.headers ? secrets.encrypt(JSON.stringify(v.headers)) : null); set('header_names', JSON.stringify(Object.keys(v.headers || {}))); }
  if ('command' in v) set('command', v.command);
  if ('args' in v) set('args', JSON.stringify(v.args));
  if ('env' in v) { set('env_enc', v.env ? secrets.encrypt(JSON.stringify(v.env)) : null); set('env_names', JSON.stringify(Object.keys(v.env || {}))); }
  if ('enabled' in v) set('enabled', v.enabled);
  if (b.tools && typeof b.tools === 'object') {
    const ts = { ...(cur.tool_settings || {}) };
    for (const [name, t] of Object.entries(b.tools)) {
      if (!t || typeof t !== 'object') continue;
      ts[name] = { ...(ts[name] || {}), ...('enabled' in t ? { enabled: !!t.enabled } : {}), ...('auto' in t ? { auto: !!t.auto } : {}) };
    }
    set('tool_settings', JSON.stringify(ts));
  }
  set('updated_at', new Date());
  const r = await db.query(`UPDATE mcp_servers SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
  const connectionChanged = ['url', 'headers', 'command', 'args', 'env', 'transport', 'enabled'].some((k) => k in v);
  if (connectionChanged) await disconnect(cur.id);
  return r.rows[0];
}

async function remove(userId, id) {
  const cur = await get(userId, id);
  if (!cur) return false;
  await disconnect(cur.id);
  await db.query('DELETE FROM mcp_servers WHERE id = $1', [cur.id]);
  return true;
}

function transportFor(row) {
  if (row.transport === 'http') {
    const headers = row.headers_enc ? JSON.parse(secrets.decrypt(row.headers_enc)) : {};
    return new HttpTransport({ url: row.url, headers });
  }
  const env = row.env_enc ? JSON.parse(secrets.decrypt(row.env_enc)) : {};
  return new NodeStdioTransport({ command: row.command, args: row.args || [], env, userId: row.user_id });
}

async function session(row) {
  const id = Number(row.id);
  const s = sessions.get(id);
  if (s && !s.client.closed) { s.lastUsed = Date.now(); return s.promise; }
  const client = new McpClient(transportFor(row));
  const entry = { client, lastUsed: Date.now(), promise: null };
  entry.promise = client.connect().then(() => client).catch((e) => { sessions.delete(id); client.close().catch(() => {}); throw e; });
  sessions.set(id, entry);
  return entry.promise;
}

async function disconnect(id) {
  const s = sessions.get(Number(id));
  if (!s) return;
  sessions.delete(Number(id));
  try { await s.client.close(); } catch { /* ignore */ }
}

// Connect, list tools, cache them. Returns the updated row.
async function refresh(userId, id) {
  const row = await get(userId, id);
  if (!row) return null;
  try {
    const client = await session(row);
    const tools = (await client.listTools()).map((t) => ({
      name: String(t.name || '').slice(0, 128), description: String(t.description || '').slice(0, 2000),
      input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      read_only: !!(t.annotations && t.annotations.readOnlyHint),
    })).filter((t) => t.name);
    const r = await db.query(`UPDATE mcp_servers SET tools_cache = $2, last_error = NULL, refreshed_at = now() WHERE id = $1 RETURNING *`, [row.id, JSON.stringify(tools)]);
    return r.rows[0];
  } catch (e) {
    const r = await db.query('UPDATE mcp_servers SET last_error = $2, refreshed_at = now() WHERE id = $1 RETURNING *', [row.id, String(e.message).slice(0, 500)]);
    return r.rows[0];
  }
}

// Turn an MCP tools/call result into the {ok, result, file?} shape the tool loop uses.
async function formatResult(userId, r) {
  const parts = []; let file = null;
  for (const c of (r && r.content) || []) {
    if (c.type === 'text') parts.push(String(c.text || ''));
    else if (c.type === 'image' && c.data) {
      const buf = Buffer.from(c.data, 'base64');
      if (!file && buf.length <= files.MAX) {
        const f = await files.save(userId, 'mcp-image', c.mimeType || 'image/png', buf);
        file = { id: f.id, url: f.url, mime: f.mime };
        parts.push(`[image shown to the owner: ${f.url}]`);
      } else parts.push(`[image ${c.mimeType || ''}]`);
    } else if (c.type === 'resource' && c.resource) parts.push(c.resource.text ? String(c.resource.text) : `[resource ${c.resource.uri || ''}]`);
    else if (c.type === 'resource_link') parts.push(`[resource ${c.uri || c.name || ''}]`);
    else if (c.type === 'audio') parts.push('[audio]');
  }
  if (!parts.length && r && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  let text = parts.join('\n').trim() || '(no output)';
  if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated, ${text.length - MAX_RESULT_CHARS} more characters]`;
  return { ok: !(r && r.isError), result: text, ...(file ? { file } : {}) };
}

async function callTool(userId, row, toolName, args, { timeoutMs = 120000 } = {}) {
  try {
    const client = await session(row);
    const r = await client.callTool(toolName, args, timeoutMs);
    return await formatResult(userId, r);
  } catch (e) {
    return { ok: false, result: `MCP server ${row.name}: ${e.message}` };
  }
}

const reaper = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastUsed > IDLE_MS) disconnect(id);
}, 60000);
reaper.unref();

async function closeAll() { await Promise.all([...sessions.keys()].map((id) => disconnect(id))); }

module.exports = { list, get, create, update, remove, refresh, callTool, view, disconnect, closeAll, slugify, formatResult };
