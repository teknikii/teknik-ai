'use strict';
// Teknik plugins: a teknik-plugin.json manifest that adds tools, quick prompts and settings.
// Tools run either at the plugin's own HTTP endpoint (POST {tool, arguments, settings}) or as a
// templated HTTP request (no server needed), or the plugin points at an MCP server. See docs/plugins.md.
const fs = require('fs');
const path = require('path');
const db = require('../db');
const secrets = require('../secrets');
const mcp = require('../mcp/manager');

const MANIFEST = 'teknik-plugin.json';
const MAX_MANIFEST = 256 * 1024;
const MAX_RESULT = 100 * 1024;
const TOOL_TIMEOUT_MS = 30000;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function bad(msg, status = 400) { return Object.assign(new Error(msg), { status, type: 'invalid_request' }); }

// Validate and normalize a manifest. Throws a 400 with a precise message.
function validateManifest(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('manifest must be a JSON object');
  const id = String(m.id || '').toLowerCase();
  if (!NAME_RE.test(id)) throw bad('manifest "id" must be lowercase letters, digits, - or _ (max 40)');
  const name = String(m.name || '').trim().slice(0, 60);
  if (!name) throw bad('manifest "name" is required');
  const out = {
    schema: 1, id, name, version: String(m.version || '0.0.0').slice(0, 20), description: String(m.description || '').slice(0, 500),
    base_url: m.base_url ? String(m.base_url) : null, settings: { fields: [] }, prompts: [], tools: [], mcp: null,
  };
  if (out.base_url) { try { const u = new URL(out.base_url); if (!['http:', 'https:'].includes(u.protocol)) throw 0; } catch { throw bad('"base_url" must be an http(s) URL'); } }
  for (const f of (m.settings && m.settings.fields) || []) {
    const key = String(f.key || '');
    if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) throw bad(`bad settings key "${key}"`);
    out.settings.fields.push({ key, label: String(f.label || key).slice(0, 80), type: ['string', 'number', 'boolean'].includes(f.type) ? f.type : 'string',
      secret: !!f.secret, required: !!f.required, default: f.default === undefined ? '' : f.default, help: String(f.help || '').slice(0, 300) });
  }
  for (const p of m.prompts || []) {
    const pname = String(p.name || '').toLowerCase();
    if (!NAME_RE.test(pname)) throw bad(`bad prompt name "${p.name}"`);
    if (!p.prompt) throw bad(`prompt "${pname}" has no text`);
    out.prompts.push({ name: pname, title: String(p.title || pname).slice(0, 80), description: String(p.description || '').slice(0, 300), prompt: String(p.prompt).slice(0, 8000) });
  }
  for (const t of m.tools || []) {
    const tname = String(t.name || '').toLowerCase();
    if (!NAME_RE.test(tname)) throw bad(`bad tool name "${t.name}"`);
    const tool = { name: tname, description: String(t.description || '').slice(0, 1000),
      parameters: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} }, read_only: !!t.read_only };
    if (t.endpoint) tool.endpoint = String(t.endpoint).slice(0, 500);
    else if (t.request && t.request.url) {
      const method = String(t.request.method || 'GET').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw bad(`tool "${tname}": bad request method`);
      tool.request = { method, url: String(t.request.url), headers: t.request.headers && typeof t.request.headers === 'object' ? t.request.headers : {}, body: t.request.body ?? null };
    } else throw bad(`tool "${tname}" needs "endpoint" or "request"`);
    out.tools.push(tool);
  }
  if (m.mcp) {
    if (!['http', 'stdio'].includes(m.mcp.transport)) throw bad('"mcp.transport" must be http or stdio');
    out.mcp = { transport: m.mcp.transport, url: m.mcp.url || null, headers: m.mcp.headers || {}, command: m.mcp.command || null, args: m.mcp.args || [], env: m.mcp.env || {} };
  }
  if (!out.tools.length && !out.prompts.length && !out.mcp) throw bad('a plugin needs at least one tool, prompt or mcp server');
  return out;
}

async function readLimited(res, max) {
  const chunks = []; let size = 0;
  for await (const c of res.body) {
    size += c.length;
    if (size > max) { chunks.push(Buffer.from(c).subarray(0, Math.max(0, max - (size - c.length)))); return { buf: Buffer.concat(chunks), truncated: true }; }
    chunks.push(Buffer.from(c));
  }
  return { buf: Buffer.concat(chunks), truncated: false };
}

// Load a manifest from {url} or {path} (a folder on this server, or the manifest file itself).
async function loadSource(b) {
  if (b.url) {
    let u; try { u = new URL(String(b.url)); } catch { throw bad('url must be a full http(s) address'); }
    if (!['http:', 'https:'].includes(u.protocol)) throw bad('url must be http or https');
    if (!u.pathname.endsWith('.json')) u = new URL(MANIFEST, u.href.endsWith('/') ? u.href : `${u.href}/`);
    let res;
    try { res = await fetch(u, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' } }); } catch (e) { throw bad(`could not fetch the manifest: ${e.cause ? e.cause.code || e.cause.message : e.message}`); }
    if (!res.ok) throw bad(`could not fetch the manifest: HTTP ${res.status}`);
    const { buf, truncated } = await readLimited(res, MAX_MANIFEST);
    if (truncated) throw bad('manifest is too large');
    let m; try { m = JSON.parse(buf.toString('utf8')); } catch { throw bad('manifest is not valid JSON'); }
    const manifest = validateManifest(m);
    return { manifest, source: u.toString(), base_url: manifest.base_url || new URL('.', u).toString() };
  }
  if (b.path) {
    let p = path.resolve(String(b.path));
    if (!p.endsWith('.json')) p = path.join(p, MANIFEST);
    if (path.basename(p) !== MANIFEST) throw bad(`the file must be named ${MANIFEST}`);
    let raw;
    try { const st = fs.statSync(p); if (st.size > MAX_MANIFEST) throw bad('manifest is too large'); raw = fs.readFileSync(p, 'utf8'); }
    catch (e) { if (e.status) throw e; throw bad(`no ${MANIFEST} at ${path.dirname(p)}`); }
    let m; try { m = JSON.parse(raw); } catch { throw bad('manifest is not valid JSON'); }
    const manifest = validateManifest(m);
    return { manifest, source: p, base_url: manifest.base_url || null };
  }
  throw bad('give a "url" or a "path"');
}

function readSettings(row) { return row.settings_enc ? JSON.parse(secrets.decrypt(row.settings_enc)) : {}; }

function settingsWithDefaults(row) {
  const s = readSettings(row);
  for (const f of row.manifest.settings.fields) if (s[f.key] === undefined || s[f.key] === '') s[f.key] = f.default;
  return s;
}

function render(tpl, ctx, encode) {
  return String(tpl).replace(/\{\{\s*(args|settings)\.([a-zA-Z0-9_]+)\s*\}\}/g, (_, scope, key) => {
    const v = ctx[scope][key];
    const s = v === undefined || v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
    return encode ? encodeURIComponent(s) : s;
  });
}

function renderBody(body, ctx) {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return render(body, ctx, false);
  if (Array.isArray(body)) return body.map((x) => renderBody(x, ctx));
  if (typeof body === 'object') return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, renderBody(v, ctx)]));
  return body;
}

function view(row) {
  const s = readSettings(row);
  const ts = row.tool_settings || {};
  return {
    id: Number(row.id), slug: row.slug, name: row.name, version: row.version, description: row.description, enabled: row.enabled,
    source: row.source, base_url: row.base_url,
    settings: row.manifest.settings.fields.map((f) => ({ ...f, has_value: s[f.key] !== undefined && s[f.key] !== '', value: f.secret ? undefined : (s[f.key] ?? f.default) })),
    prompts: row.manifest.prompts,
    tools: row.manifest.tools.map((t) => ({ name: t.name, description: t.description, read_only: t.read_only,
      enabled: !(ts[t.name] && ts[t.name].enabled === false), auto: !!(ts[t.name] && ts[t.name].auto) })),
    mcp_server_id: row.mcp_server_id ? Number(row.mcp_server_id) : null,
  };
}

async function list(userId) {
  const r = await db.query(`SELECT p.*, (SELECT id FROM mcp_servers m WHERE m.plugin_id = p.id LIMIT 1) AS mcp_server_id FROM plugins p WHERE p.user_id = $1 ORDER BY p.id`, [userId]);
  return r.rows;
}

async function get(userId, id) {
  const r = await db.query(`SELECT p.*, (SELECT id FROM mcp_servers m WHERE m.plugin_id = p.id LIMIT 1) AS mcp_server_id FROM plugins p WHERE p.id = $1 AND p.user_id = $2`, [Number(id) || 0, userId]);
  return r.rows[0] || null;
}

async function syncMcp(userId, row) {
  const m = row.manifest.mcp;
  const existing = await db.query('SELECT id FROM mcp_servers WHERE plugin_id = $1', [row.id]);
  if (!m) { for (const x of existing.rows) await mcp.remove(userId, x.id); return; }
  const s = settingsWithDefaults(row);
  const ctx = { args: {}, settings: s };
  const spec = m.transport === 'http'
    ? { transport: 'http', url: render(m.url, ctx, false), headers: Object.fromEntries(Object.entries(m.headers || {}).map(([k, v]) => [k, render(v, ctx, false)])) }
    : { transport: 'stdio', command: m.command, args: (m.args || []).map((a) => render(a, ctx, false)), env: Object.fromEntries(Object.entries(m.env || {}).map(([k, v]) => [k, render(v, ctx, false)])) };
  if (existing.rowCount) await mcp.update(userId, existing.rows[0].id, { ...spec, enabled: row.enabled });
  else await mcp.create(userId, { name: row.name, slug: row.slug, ...spec, enabled: row.enabled }, { pluginId: row.id });
}

async function install(userId, b) {
  const { manifest, source, base_url } = await loadSource(b || {});
  const dupe = await db.query('SELECT id FROM plugins WHERE user_id = $1 AND slug = $2', [userId, manifest.id]);
  let row;
  if (dupe.rowCount) {
    // Same plugin id: an upgrade. Keep settings and tool choices.
    row = (await db.query(`UPDATE plugins SET name=$2, version=$3, description=$4, manifest=$5, source=$6, base_url=$7, updated_at=now() WHERE id=$1 RETURNING *`,
      [dupe.rows[0].id, manifest.name, manifest.version, manifest.description, JSON.stringify(manifest), source, base_url])).rows[0];
  } else {
    row = (await db.query(`INSERT INTO plugins (user_id, slug, name, version, description, manifest, source, base_url) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [userId, manifest.id, manifest.name, manifest.version, manifest.description, JSON.stringify(manifest), source, base_url])).rows[0];
  }
  await syncMcp(userId, row);
  return get(userId, row.id);
}

async function update(userId, id, b) {
  const cur = await get(userId, id);
  if (!cur) return null;
  const sets = []; const vals = [cur.id];
  const set = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
  if ('enabled' in b) set('enabled', !!b.enabled);
  if (b.settings && typeof b.settings === 'object') {
    const s = readSettings(cur);
    for (const f of cur.manifest.settings.fields) {
      if (!(f.key in b.settings)) continue;
      const v = b.settings[f.key];
      if (v === null) { delete s[f.key]; continue; }
      s[f.key] = f.type === 'number' ? Number(v) : f.type === 'boolean' ? !!v : String(v).slice(0, 4000);
    }
    set('settings_enc', secrets.encrypt(JSON.stringify(s)));
  }
  if (b.tools && typeof b.tools === 'object') {
    const ts = { ...(cur.tool_settings || {}) };
    for (const [name, t] of Object.entries(b.tools)) {
      if (!t || typeof t !== 'object' || !cur.manifest.tools.some((x) => x.name === name)) continue;
      ts[name] = { ...(ts[name] || {}), ...('enabled' in t ? { enabled: !!t.enabled } : {}), ...('auto' in t ? { auto: !!t.auto } : {}) };
    }
    set('tool_settings', JSON.stringify(ts));
  }
  set('updated_at', new Date());
  await db.query(`UPDATE plugins SET ${sets.join(', ')} WHERE id = $1`, vals);
  const row = await get(userId, cur.id);
  if ('enabled' in b || b.settings) await syncMcp(userId, row);
  return row;
}

async function remove(userId, id) {
  const cur = await get(userId, id);
  if (!cur) return false;
  const m = await db.query('SELECT id FROM mcp_servers WHERE plugin_id = $1', [cur.id]);
  for (const x of m.rows) await mcp.disconnect(x.id);
  await db.query('DELETE FROM plugins WHERE id = $1', [cur.id]); // cascades to its mcp server
  return true;
}

async function prompts(userId) {
  const r = await db.query('SELECT slug, name, manifest FROM plugins WHERE user_id = $1 AND enabled ORDER BY id', [userId]);
  const out = [];
  for (const p of r.rows) for (const pr of p.manifest.prompts || []) out.push({ plugin: p.slug, plugin_name: p.name, ...pr });
  return out;
}

// Run one plugin tool. Returns {ok, result}.
async function runTool(row, tool, args) {
  const settings = settingsWithDefaults(row);
  const missing = row.manifest.settings.fields.filter((f) => f.required && (settings[f.key] === undefined || settings[f.key] === ''));
  if (missing.length) return { ok: false, result: `The ${row.name} plugin needs ${missing.map((f) => f.label).join(', ')} in Settings first.` };
  let url; let init;
  try {
    if (tool.endpoint) {
      if (!row.base_url && !/^https?:\/\//.test(tool.endpoint)) return { ok: false, result: `The ${row.name} plugin has no base_url for its endpoint.` };
      url = new URL(tool.endpoint.replace(/^\//, ''), row.base_url && row.base_url.endsWith('/') ? row.base_url : `${row.base_url || ''}/`).toString();
      init = { method: 'POST', headers: { 'content-type': 'application/json', 'x-teknik-plugin': row.slug }, body: JSON.stringify({ tool: tool.name, arguments: args || {}, settings }) };
    } else {
      const ctx = { args: args || {}, settings };
      url = render(tool.request.url, ctx, true);
      if (!/^https?:\/\//.test(url)) url = new URL(url.replace(/^\//, ''), row.base_url && row.base_url.endsWith('/') ? row.base_url : `${row.base_url || ''}/`).toString();
      const headers = Object.fromEntries(Object.entries(tool.request.headers || {}).map(([k, v]) => [k, render(v, ctx, false)]));
      const body = renderBody(tool.request.body, ctx);
      init = { method: tool.request.method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) };
    }
  } catch (e) { return { ok: false, result: `plugin ${row.name}: bad tool address (${e.message})` }; }
  let res;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(TOOL_TIMEOUT_MS) }); }
  catch (e) { return { ok: false, result: `plugin ${row.name}: ${e.name === 'TimeoutError' ? 'timed out' : (e.cause ? e.cause.code || e.cause.message : e.message)}` }; }
  const { buf, truncated } = await readLimited(res, MAX_RESULT);
  let text = buf.toString('utf8');
  let ok = res.ok;
  if ((res.headers.get('content-type') || '').includes('json') && !truncated) {
    try {
      const j = JSON.parse(text);
      if (tool.endpoint && j && typeof j === 'object' && !Array.isArray(j) && ('result' in j || 'error' in j)) {
        if (j.error) { ok = false; text = String(j.error); }
        else text = typeof j.result === 'string' ? j.result : JSON.stringify(j.result, null, 2);
        if (j.ok === false) ok = false;
      } else text = JSON.stringify(j, null, 2);
    } catch { /* keep text */ }
  }
  if (!res.ok && !text) text = `HTTP ${res.status}`;
  if (truncated) text += '\n[truncated]';
  return { ok, result: text.slice(0, MAX_RESULT + 20) || '(no output)' };
}

module.exports = { MANIFEST, validateManifest, loadSource, install, update, remove, list, get, view, prompts, runTool, render };
