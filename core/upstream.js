'use strict';
// Turns a model name into "where to send this" and sends it.
// Order: connected nodes first (the home PC), then direct backends from config.
const config = require('./config');
const nodes = require('./nodes');

const direct = config.directBackends.map((b) => ({ ...b, url: b.url.replace(/\/$/, ''), models: [] }));

async function refreshDirect() {
  await Promise.all(direct.map(async (b) => {
    try {
      const r = await fetch(`${b.url}/v1/models`, { headers: b.apiKey ? { authorization: `Bearer ${b.apiKey}` } : {}, signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      b.models = (j.data || []).map((m) => m.id);
    } catch { b.models = []; }
  }));
}
if (direct.length) { refreshDirect(); setInterval(refreshDirect, 60000).unref(); }

function resolveModel(name) {
  const m = config.models;
  const wanted = name || m.default;
  const alias = m.aliases[wanted];
  return { requested: wanted, target: alias ? alias.target : wanted };
}

// Is anything able to serve this (already resolved) target model?
function available(target) {
  return !!nodes.pickNode(target) || direct.some((b) => b.models.includes(target));
}

function listModels() {
  const created = Math.floor(Date.now() / 1000);
  const out = [];
  for (const [id, a] of Object.entries(config.models.aliases)) {
    out.push({ id, object: 'model', created, owned_by: 'teknik', description: a.description, available: available(a.target) });
  }
  const raw = new Set();
  for (const n of nodes.list()) n.models.forEach((x) => raw.add(x));
  for (const b of direct) b.models.forEach((x) => raw.add(x));
  for (const id of raw) if (!config.models.aliases[id]) out.push({ id, object: 'model', created, owned_by: 'teknik-node', available: true });
  return out;
}

// Send an OpenAI-style request. `body` is an object; its `model` is replaced with the resolved target.
// Resolves {status, headers, body: AsyncIterable<Buffer>, via}.
async function send(path, body, signal) {
  const { target } = resolveModel(body.model);
  return sendRaw(path, body.model, JSON.stringify({ ...body, model: target }), 'application/json', signal);
}

// Send a raw body (JSON or multipart) to whatever serves `model`.
async function sendRaw(path, model, payload, contentType, signal) {
  const { requested, target } = resolveModel(model);
  const node = nodes.pickNode(target);
  if (node) {
    const res = await nodes.request(node, {
      method: 'POST', path, headers: { 'content-type': contentType }, body: payload,
    }, signal);
    return { ...res, via: node.name, requested, target };
  }
  const b = direct.find((x) => x.models.includes(target));
  if (b) {
    const r = await fetch(`${b.url}${path}`, {
      method: 'POST', body: payload, signal,
      headers: { 'content-type': contentType, ...(b.apiKey ? { authorization: `Bearer ${b.apiKey}` } : {}) },
    });
    return { status: r.status, headers: Object.fromEntries(r.headers), body: r.body, via: b.name, requested, target };
  }
  const anyNode = nodes.list().length > 0;
  const err = new Error(anyNode
    ? `No connected computer serves the model "${target}" (asked for "${requested}").`
    : 'Your home PC is offline, so no model is available right now.');
  err.status = 503;
  err.type = anyNode ? 'model_not_available' : 'backend_offline';
  throw err;
}

module.exports = { resolveModel, listModels, send, sendRaw, available };
