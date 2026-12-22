'use strict';
// Turns a model name into "where to send this" and sends it.
// Order: connected Engines (nodes) this user may use first (modelNodes, contracts section 31), then the user's own providers (BYO AI), then direct backends.
//   - Role aliases (main, coder, quick; old names teknik, teknik-code, teknik-fast) go to the Engine model they name when one serves it;
//     otherwise to the provider:model mapped in settings.aliases; otherwise to the first enabled provider.
//   - "<provider-slug>:<model>" goes to that provider.
// Anthropic providers are translated to and from the OpenAI wire format by the shared provider layer.
const config = require('./config');
const nodes = require('./nodes');
const providers = require('./providers');
const settings = require('./settings');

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
  return { requested: wanted, target: alias ? alias.target : wanted, isAlias: !!alias, role: alias ? (alias.role || wanted) : null };
}

// Every alias id that means the same role (e.g. main + teknik), canonical first.
function roleKeys(role) {
  const a = config.models.aliases;
  return [role, ...Object.keys(a).filter((k) => k !== role && (a[k].role || k) === role)];
}

// Model serving (contracts section 31): the connected computers whose models this user may use. Their own computers,
// plus the Core owner's while the owner shares them (settings.share_computer_models, default on). Another user's
// computer never serves them, and its name never shows. sharing = settings.modelSharing(); null shares nothing.
function modelNodes(userId, sharing) {
  if (userId === undefined || userId === null) return [];
  const mine = nodes.forUser(userId);
  if (!sharing || !sharing.share || sharing.ownerId === null || String(sharing.ownerId) === String(userId)) return mine;
  return [...mine, ...nodes.forUser(sharing.ownerId)];
}
async function usableNodes(userId) {
  if (userId === undefined || userId === null) return [];
  return modelNodes(userId, await settings.modelSharing().catch(() => null));
}

// Is a computer of this user or a direct backend able to serve this (already resolved) target model? (no providers)
// Synchronous: uses the sharing setting as last read (settings.get and route read it).
function available(target, userId) {
  return !!nodes.pickNode(target, modelNodes(userId, settings.modelSharingNow())) || direct.some((b) => b.models.includes(target));
}

// Where would `model` go for this user? Returns {kind:'node'|'direct'|'provider', ...} or null.
async function route(model, userId) {
  const { requested, target, isAlias, role } = resolveModel(model);
  const node = nodes.pickNode(target, await usableNodes(userId));
  if (node) return { kind: 'node', node, requested, target };
  if (userId) {
    if (isAlias) {
      const s = await settings.get(userId);
      // A mapping saved under either the role id or an old alias name counts (e.g. main and teknik).
      const keys = [requested, ...roleKeys(role).filter((k) => k !== requested)];
      const map = s.aliases && keys.map((k) => s.aliases[k]).find((v) => v && v.provider_id && v.model);
      if (map && map.provider_id && map.model) {
        const p = await providers.runtime(userId, map.provider_id);
        if (p && p.enabled) return { kind: 'provider', provider: p, requested, target: map.model };
      }
      const p = await providers.firstEnabled(userId);
      if (p) return { kind: 'provider', provider: p, requested, target: p.defaultModel };
    } else {
      const i = String(requested).indexOf(':');
      if (i > 0) {
        const p = await providers.bySlug(userId, requested.slice(0, i));
        if (p) return { kind: 'provider', provider: p, requested, target: requested.slice(i + 1) };
      }
    }
  }
  const b = direct.find((x) => x.models.includes(target));
  if (b) return { kind: 'direct', backend: b, requested, target };
  return { kind: null, requested, target };
}

// Engine models that are services, not chat models: Main calls them through tools (images, voice).
const SERVICE_MODELS = new Set(['image', 'whisper', 'tts']);

async function listModels(userId) {
  const created = Math.floor(Date.now() / 1000);
  const out = [];
  for (const [id, a] of Object.entries(config.models.aliases)) {
    const r = await route(id, userId);
    out.push({ id, object: 'model', created, owned_by: 'teknik', description: a.description, label: a.label, role: a.role || id, deprecated: !!a.deprecated || undefined, available: !!r.kind, via: r.kind === 'provider' ? r.provider.name : r.kind === 'node' ? r.node.name : undefined });
  }
  const raw = new Set();
  for (const n of await usableNodes(userId)) n.models.forEach((x) => raw.add(x)); // never another user's computer
  for (const b of direct) b.models.forEach((x) => raw.add(x));
  // Engine-internal names that a role already covers (e.g. 'fast' = Quick) and service models stay out of the list.
  const roleTargets = new Set(Object.values(config.models.aliases).map((a) => a.target));
  for (const id of raw) if (!config.models.aliases[id] && !roleTargets.has(id) && !SERVICE_MODELS.has(id)) out.push({ id, object: 'model', created, owned_by: 'teknik-engine', available: true });
  if (userId) {
    for (const p of await providers.list(userId)) {
      if (!p.enabled) continue;
      const names = new Set([...(p.models || [])]);
      if (p.default_model) names.add(p.default_model);
      for (const m of names) out.push({ id: `${p.slug}:${m}`, object: 'model', created, owned_by: p.name, provider: p.slug, available: true });
    }
  }
  return out;
}

// Only the computers this user may use count; the message never names a computer.
async function offlineError(requested, target, userId) {
  const anyNode = (await usableNodes(userId)).length > 0;
  const err = new Error(anyNode
    ? `No connected computer or provider serves the model "${target}" (asked for "${requested}").`
    : 'No model is available: no computer with models is online and no AI provider is set up (Settings, Providers).');
  err.status = 503;
  err.type = anyNode ? 'model_not_available' : 'backend_offline';
  return err;
}

const once = (buf) => (async function* () { yield buf; })();
const jsonError = (status, message, type = 'upstream_error') => ({ status, headers: { 'content-type': 'application/json' }, body: once(Buffer.from(JSON.stringify({ error: { message, type, code: status } }))) });

// OpenAI-shaped request -> Anthropic provider -> OpenAI-shaped response (stream or not).
async function viaAnthropic(p, path, model, body, signal) {
  if (path !== '/v1/chat/completions') return jsonError(400, `${p.name} (Anthropic) only supports chat; ${path} is not available.`, 'invalid_request');
  const P = await providers.lib();
  const req = P.fromOpenAIRequest(body);
  const opts = { model, system: req.system, messages: req.messages, tools: req.tools, signal, ...req.options };
  if (!body.stream) {
    let r;
    try { r = await P.completeChat(p, opts); } catch (e) { return jsonError(e.status || 502, e.message, e.type || 'upstream_error'); }
    if (r.error) return jsonError(502, r.error);
    return { status: 200, headers: { 'content-type': 'application/json' }, body: once(Buffer.from(JSON.stringify(P.openAICompletion(r, { model })))) };
  }
  const gen = P.streamChat(p, opts);
  let first;
  try { first = await gen.next(); } catch (e) { return jsonError(e.status || 502, e.message, e.type || 'upstream_error'); }
  const enc = P.openAIChunkEncoder({ model });
  const wantUsage = !!(body.stream_options && body.stream_options.include_usage);
  async function* frames() {
    const emit = function* (ev) {
      if (ev.type === 'usage' && !wantUsage) return;
      for (const c of enc.encode(ev)) yield Buffer.from(`data: ${JSON.stringify(c)}\n\n`);
    };
    if (!first.done) yield* emit(first.value);
    try {
      for await (const ev of gen) { yield* emit(ev); if (ev.type === 'error') break; }
    } catch (e) {
      if (e.name !== 'AbortError') yield* emit({ type: 'error', message: e.message });
    }
    yield Buffer.from('data: [DONE]\n\n');
  }
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: frames() };
}

// OpenAI-compatible provider: plain passthrough with the provider's key.
async function viaOpenAI(p, path, payload, contentType, signal) {
  const url = p.baseUrl.replace(/\/+$/, '') + path.replace(/^\/v1/, '');
  let r;
  try {
    r = await fetch(url, { method: 'POST', body: payload, signal, headers: { 'content-type': contentType, ...(p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {}) } });
  } catch (e) {
    if (e.name === 'AbortError') throw Object.assign(new Error('cancelled'), { status: 499 });
    return jsonError(502, `Could not reach ${p.name}: ${e.cause ? e.cause.code || e.cause.message : e.message}`, 'provider_unreachable');
  }
  return { status: r.status, headers: Object.fromEntries(r.headers), body: r.body || once(Buffer.alloc(0)) };
}

// Send an OpenAI-style JSON request. `body.model` is resolved. ctx = {userId} enables the user's providers.
// Resolves {status, headers, body: AsyncIterable<Buffer>, via, requested, target}.
async function send(path, body, signal, ctx = {}) {
  const r = await route(body.model, ctx.userId);
  if (/\/(chat\/)?completions$/.test(path) && SERVICE_MODELS.has(r.target)) {
    const what = { image: 'makes pictures', whisper: 'turns speech into text', tts: 'reads text aloud' }[r.target];
    throw Object.assign(new Error(`"${r.target}" ${what}; it can't chat. Pick Main (or Coder/Quick) and just ask: Main uses the ${r.target} model for you.`), { status: 400, type: 'not_a_chat_model' });
  }
  if (!r.kind) throw await offlineError(r.requested, r.target, ctx.userId);
  if (r.kind === 'provider' && r.provider.kind === 'anthropic') {
    const res = await viaAnthropic(r.provider, path, r.target, { ...body, model: r.target }, signal);
    return { ...res, via: r.provider.name, requested: r.requested, target: r.target };
  }
  return dispatch(r, path, JSON.stringify({ ...body, model: r.target }), 'application/json', signal);
}

// Send a raw body (JSON or multipart) to whatever serves `model`. Multipart bodies keep their model field;
// for nodes it names the local model, for providers the caller should pass a JSON body via send().
async function sendRaw(path, model, payload, contentType, signal, ctx = {}) {
  const r = await route(model, ctx.userId);
  if (!r.kind) throw await offlineError(r.requested, r.target, ctx.userId);
  if (r.kind === 'provider' && r.provider.kind === 'anthropic') throw Object.assign(new Error(`${r.provider.name} (Anthropic) cannot serve ${path}.`), { status: 400, type: 'invalid_request' });
  return dispatch(r, path, payload, contentType, signal);
}

async function dispatch(r, path, payload, contentType, signal) {
  if (r.kind === 'node') {
    const res = await nodes.request(r.node, { method: 'POST', path, headers: { 'content-type': contentType }, body: payload }, signal);
    // kind and local: which computer to name when its model server fails (core/backend-errors.js).
    return { ...res, via: r.node.name, requested: r.requested, target: r.target, kind: 'node', local: !!(r.node.capabilities && r.node.capabilities.local) };
  }
  if (r.kind === 'provider') {
    const res = await viaOpenAI(r.provider, path, payload, contentType, signal);
    return { ...res, via: r.provider.name, requested: r.requested, target: r.target, kind: 'provider' };
  }
  const b = r.backend;
  const res = await fetch(`${b.url}${path}`, { method: 'POST', body: payload, signal, headers: { 'content-type': contentType, ...(b.apiKey ? { authorization: `Bearer ${b.apiKey}` } : {}) } });
  return { status: res.status, headers: Object.fromEntries(res.headers), body: res.body, via: b.name, requested: r.requested, target: r.target, kind: 'direct', local: true };
}

// The context size the model runs with, when the computer that serves it says (installed.ctx, keyed by the model
// server's id and role target). null when unknown (a provider, an older Engine): then the model server's own refusal
// tells the agent (context-fit.js parseOverflow).
async function contextFor(model, userId) {
  try {
    const r = await route(model, userId);
    if (!r || r.kind !== 'node') return null;
    const ctx = r.node.capabilities && r.node.capabilities.installed && r.node.capabilities.installed.ctx;
    const n = ctx && ctx[r.target];
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}

module.exports = { resolveModel, route, listModels, send, sendRaw, available, modelNodes, usableNodes, contextFor };
