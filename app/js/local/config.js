// Local mode settings, kept in this browser's localStorage. API keys live here and are only
// ever sent to the provider they belong to.
const KEY = 'teknik.local.v1';

// Presets come from the one shared provider layer.
export { PRESETS } from '../providers/index.js';

export const LOCAL_BROWSER_NOTE = 'Your browser may ask to let this site reach apps on your device or local network. Allow it so the page can talk to your local AI server.';

const DEFAULTS = { providers: [], activeProvider: null, settings: { instructions: '', default_model: null, tools: true } };

export function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (raw && typeof raw === 'object') return { ...DEFAULTS, ...raw, settings: { ...DEFAULTS.settings, ...(raw.settings || {}) } };
  } catch { /* storage blocked or corrupt */ }
  return structuredClone(DEFAULTS);
}

export function save(cfg) {
  try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { throw new Error('This browser does not allow saving settings (private mode?).'); }
  return cfg;
}

export function update(fn) { const cfg = load(); fn(cfg); return save(cfg); }

export function newId() { return (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).slice(0, 8); }

// Model ids in local mode are "<providerId>::<model>" so several providers can coexist.
export function modelId(providerId, model) { return `${providerId}::${model}`; }
export function parseModelId(id) {
  const i = String(id || '').indexOf('::');
  return i < 0 ? { providerId: null, model: id } : { providerId: id.slice(0, i), model: id.slice(i + 2) };
}

export function providerById(cfg, id) { return cfg.providers.find((p) => p.id === id) || null; }

export function activeProvider(cfg) {
  return providerById(cfg, cfg.activeProvider) || cfg.providers[0] || null;
}

export function defaultModel(cfg) {
  if (cfg.settings.default_model) {
    const { providerId } = parseModelId(cfg.settings.default_model);
    if (providerById(cfg, providerId)) return cfg.settings.default_model;
  }
  const p = activeProvider(cfg);
  return p && p.model ? modelId(p.id, p.model) : null;
}
