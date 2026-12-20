// Which AI the Code view uses. No DOM here, so tests can import it in Node.
//
// Own AI: the Code view and the chat app share one origin in the desktop app, so the Code view uses the chat app's
// own-AI providers (app/js/local/config.js, localStorage key teknik.local.v1). One provider setup covers chat and
// Code. The Code view only remembers which of those providers and which model it uses (ai.providerId, ai.model).
//
// Teknik Core: the address is a setting; the key comes from the device link and lives in the desktop app's
// credentials file (core-link.js), never in localStorage.
import * as shared from '../../../app/js/local/config.js';
import { PRESETS } from './providers.js';

const norm = (u) => String(u || '').trim().replace(/\/+$/, '');

// Settings written by older versions kept a whole provider in teknik.code.settings (preset, kind, baseUrl, apiKey,
// model). Move it into the shared provider list (reusing an identical provider), so chat and Code use the same one.
// Returns true when something changed. cfg is the shared config object and is changed in place.
export function migrateLegacy(ai, cfg) {
  if (!ai || !ai.baseUrl) return false;
  const preset = PRESETS.find((p) => p.id === ai.preset) || PRESETS[PRESETS.length - 1];
  const kind = ai.kind || preset.kind;
  const baseUrl = norm(ai.baseUrl);
  const apiKey = String(ai.apiKey || '');
  let p = cfg.providers.find((x) => x.kind === kind && norm(x.baseUrl) === baseUrl && String(x.apiKey || '') === apiKey);
  if (!p) {
    p = { id: shared.newId(), preset: preset.id, kind, name: preset.id === 'custom' ? 'Other (OpenAI-compatible)' : preset.name, baseUrl, apiKey,
      model: ai.model || '', tools: true, thinking: false, models: [] };
    cfg.providers.push(p);
    if (!cfg.activeProvider) cfg.activeProvider = p.id;
  }
  ai.providerId = p.id;
  if (ai.model) ai.model = String(ai.model); else ai.model = p.model || '';
  for (const k of ['preset', 'kind', 'baseUrl', 'apiKey']) delete ai[k];
  return true;
}

// The provider and model the Code view uses in own-AI mode, or null when the chat app has no usable provider.
// Order: the provider picked in Code settings, then the chat app's default model, then its active provider.
export function resolveOwn(ai, cfg) {
  const providers = (cfg && cfg.providers) || [];
  let p = ai && ai.providerId ? providers.find((x) => x.id === ai.providerId) : null;
  let model = p ? (ai.model || p.model || '') : '';
  if (!p) {
    const def = shared.defaultModel(cfg);
    if (def) {
      const ref = shared.parseModelId(def);
      p = shared.providerById(cfg, ref.providerId);
      model = ref.model;
    }
  }
  if (!p) { p = shared.activeProvider(cfg); model = p ? p.model || '' : ''; }
  if (!p || !p.baseUrl || !model) return null;
  return {
    provider: { kind: p.kind || 'openai', baseUrl: norm(p.baseUrl), apiKey: p.apiKey || '', name: p.name || 'AI', thinking: !!p.thinking },
    model, providerId: p.id, modelRef: shared.modelId(p.id, model), label: `${p.name || 'AI'}, ${model}`,
  };
}

export const loadShared = () => shared.load();
export const saveShared = (cfg) => shared.save(cfg);
export const newProviderId = () => shared.newId();
export { shared };
