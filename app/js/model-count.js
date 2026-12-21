// How many models: one definition for the whole app (sidebar, Settings > AI and models, Computers and models).
// A model is a model file a computer has in its model store. Each computer reports them (capabilities.installed:
// {count, names, loaded}). The model server's ids are not models: they also hold the roles (Main, Coder, Quick all
// pointing at one file), the old role names and the services (images, voice), so one model looked like 4 or 8.
// packages/cli/lib/model-count.js is the same rule for the teknik command; test/model-count.test.js keeps them equal.

// Names a model server uses that are roles or services, never a model of their own (core/upstream.js listModels).
const NOT_MODELS = new Set(['main', 'coder', 'quick', 'fast', 'vision', 'teknik', 'teknik-code', 'teknik-fast', 'image', 'whisper', 'tts']);

/** {count, loaded|null} for one computer (an /api/status node, an /api/engines or /api/computers entry). */
export function computerModels(c) {
  if (!c || c.offline || c.online === false) return { count: 0, loaded: null };
  const inst = c.installed || (c.capabilities && c.capabilities.installed) || null;
  if (inst && Number.isInteger(inst.count)) return { count: inst.count, loaded: Number.isInteger(inst.loaded) ? inst.loaded : null };
  // An Engine too old to report its store: its model server ids without the roles and services.
  const ids = new Set((c.models || []).filter((id) => typeof id === 'string' && !NOT_MODELS.has(id)));
  return { count: ids.size, loaded: null };
}

/** The models on all these computers: {count, loaded|null}. */
export function countModels(computers) {
  let count = 0; let loaded = 0; let known = true;
  for (const c of computers || []) {
    const m = computerModels(c);
    count += m.count;
    if (m.loaded === null) known = false; else loaded += m.loaded;
  }
  return { count, loaded: known && (computers || []).length ? loaded : null };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** "1 model, loaded", "3 models, 1 loaded", "2 models", "No models yet". */
export function modelsText({ count, loaded } = {}) {
  if (!count) return 'No models yet';
  const base = plural(count, 'model', 'models');
  if (loaded === null || loaded === undefined) return base;
  if (count === 1) return loaded ? `${base}, loaded` : base;
  return loaded ? `${base}, ${loaded} loaded` : base;
}

/** Models that providers (OpenAI, Anthropic, ...) offer, from /api/status models. */
export function providerModels(status) {
  return ((status && status.models) || []).filter((m) => m && m.provider && m.available !== false && !m.deprecated).length;
}
