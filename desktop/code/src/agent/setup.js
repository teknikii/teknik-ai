// The one place the Code view's agent reads the app's AI setup. Everything else in agent/ goes through aiSetup(), so
// when the AI setup moves (the main app's setup, WP-U1) only this function changes.
//
// Returns one of
//   {mode:'core', core, key, model}                       a signed-in Teknik Core (model: coder, main or quick)
//   {mode:'own', kind, baseUrl, apiKey, model, name, modelRef}   the user's own provider
//   null                                                  no AI set up yet
import { providerFrom, aiConfigured } from '../settings.js';
import { session, normCore } from '../core-link.js';

export function aiSetup(settings) {
  const ai = settings && settings.ai;
  if (!ai || !aiConfigured(ai)) return null;
  if (ai.mode === 'core') {
    const core = normCore(ai.coreUrl);
    const key = session.keyFor(core);
    return key ? { mode: 'core', core, key, model: ai.coreModel || 'coder' } : null;
  }
  const own = providerFrom(ai);
  if (!own || !own.provider) return null;
  const p = own.provider;
  return { mode: 'own', kind: p.kind || 'openai', baseUrl: p.baseUrl, apiKey: p.apiKey || '', model: own.model, name: p.name || 'AI', modelRef: own.modelRef || null };
}

// A short label for the panel header.
export function setupLabel(setup) {
  if (!setup) return 'Not set up';
  return setup.mode === 'core' ? `Teknik Core, ${setup.model}` : `${setup.name}, ${setup.model}`;
}
