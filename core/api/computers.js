'use strict';
// /api/computers: which of your computers Hands-on can use, and the default one (docs/contracts.md section 31).
//   GET /api/computers          {data:[computer], default}   scope computers or conversations (the chat picker)
//   PUT /api/computers/default  {name|null} -> {default}      scope computers; same as PATCH /api/settings default_computer
// Owner only, like /api/engines: other users get 403. The list holds the owner's connected computers plus the default
// when it is offline, sorted by name. Folders (roots, files) and sessions are filled in by later work (sections 34, 36).
const nodes = require('../nodes');
const settings = require('../settings');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

const OWNER = () => process.env.TEKNIK_OWNER || 'owner';

function ownerOnly(req, res) {
  if (req.user && req.user.userName === OWNER()) return true;
  error(res, 403, 'only the owner can use computers', 'forbidden');
  return false;
}

function view(n) {
  const c = n.capabilities || {};
  const roots = Array.isArray(c.roots) ? c.roots.filter((r) => r && typeof r.id === 'string').map((r) => ({ id: r.id, label: String(r.label || r.id), write: r.write !== false })) : [];
  return {
    name: n.name, online: true, version: n.version || null, workspace: c.workspace || null, sandbox: c.sandbox || null,
    tools: nodes.hasTools(n), files: c.files === true, roots, sessions: c.sessions === true, local: c.local === true, installed: c.installed || null,
    connected_at: n.connectedAt ? n.connectedAt.toISOString() : null,
  };
}
const offline = (name) => ({ name, online: false, version: null, workspace: null, sandbox: null, tools: false, files: false, roots: [], sessions: false, local: false, installed: null, connected_at: null });

// The user's computers for the picker: connected ones (one row per name, the one with tools first) plus the default.
function computersOf(userId, def) {
  const byName = new Map();
  for (const n of nodes.forUser(userId)) {
    const cur = byName.get(n.name);
    if (!cur || (!nodes.hasTools(cur) && nodes.hasTools(n))) byName.set(n.name, n);
  }
  const out = [...byName.values()].map(view);
  if (def && !byName.has(def)) out.push(offline(def));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function list(req, res) {
  if (!ownerOnly(req, res)) return;
  const s = await settings.get(req.user.userId);
  const def = s.default_computer || null;
  json(res, 200, { data: computersOf(req.user.userId, def), default: def });
}

async function setDefault(req, res) {
  if (!ownerOnly(req, res)) return;
  const b = await readJson(req);
  if (!b || typeof b !== 'object' || !('name' in b)) return error(res, 400, 'send {name} (a computer name, or null for none)', 'invalid_request');
  const out = await settings.patch(req.user.userId, { default_computer: b.name });
  audit.event(req, 'settings.update', null, { fields: ['default_computer'], via: 'computers' });
  json(res, 200, { default: out.default_computer || null });
}

function register(router) {
  router.add('GET', '/api/computers', list, { scope: ['computers', 'conversations'] });
  router.add('PUT', '/api/computers/default', setDefault, { scope: 'computers' });
}

module.exports = { register, computersOf, view };
