// Local mode settings, kept in this browser's localStorage. API keys live here and are only
// ever sent to the provider they belong to.
const KEY = 'teknik.local.v1';

export const PRESETS = [
  { id: 'ollama', name: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', needsKey: false, local: true,
    help: 'Ollama only answers web pages on localhost by default. Start it with OLLAMA_ORIGINS set to this site, for example: OLLAMA_ORIGINS="{ORIGIN}" ollama serve. For the Chrome extension add chrome-extension://* to the list.' },
  { id: 'llamacpp', name: 'llama.cpp / llama-swap', kind: 'openai', baseUrl: 'http://localhost:8080/v1', needsKey: false, local: true,
    help: 'llama-server and llama-swap allow any website by default. If you set --cors-origins (llama-server) or security.cors.allowedOrigins (llama-swap), add {ORIGIN} to it.' },
  { id: 'lmstudio', name: 'LM Studio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false, local: true,
    help: 'Turn on Enable CORS in LM Studio\'s server settings, or start it with: lms server start --cors.' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', needsKey: true },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true },
  { id: 'together', name: 'Together', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true },
  { id: 'custom', name: 'Other (OpenAI-compatible)', kind: 'openai', baseUrl: '', needsKey: false },
];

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
