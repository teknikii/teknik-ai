'use strict';
// The OpenCode provider entries Teknik writes, in one place: `teknik code` (commands/code.js, local/opencode.js) and
// the desktop app's Code view agent (desktop/code/src/agent/config.js, bundled by esbuild) both build their OpenCode
// config from these, so the terminal and the app talk to the same models the same way.
// Pure: no requires, no files, no environment. Keys are never put in here, only references such as
// `{env:TEKNIK_API_KEY}` or `{file:...}`.

const cleanUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

const model = (name, input, context, output) => ({ name, capabilities: { tools: true, input, output: ['text'] }, limit: { context, output } });
const CORE_MODELS = {
  coder: model('Coder (coding model)', ['text'], 65536, 16384),
  main: model('Main (everyday model, sees images)', ['text', 'image'], 32768, 8192),
  quick: model('Quick (fast replies)', ['text'], 32768, 8192),
};

// A Teknik Core as the `teknik` provider (its OpenAI-compatible /v1).
function coreProvider(core, keyRef) {
  return {
    name: 'Teknik',
    env: ['TEKNIK_API_KEY'],
    package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: `${cleanUrl(core)}/v1`, apiKey: keyRef, headerTimeout: 600000 },
    models: JSON.parse(JSON.stringify(CORE_MODELS)),
  };
}

// The user's own provider as `teknik-own`. kind: 'openai' (any OpenAI-compatible server) or 'anthropic'.
const OWN_PROVIDER_ID = 'teknik-own';
const OWN_PACKAGES = {
  openai: '@opencode/ai/providers/openai-compatible',
  anthropic: '@opencode/ai/providers/anthropic',
};
function ownProvider({ kind, baseUrl, model: id, name }, keyRef) {
  const k = kind === 'anthropic' ? 'anthropic' : 'openai';
  const settings = { baseURL: cleanUrl(baseUrl), headerTimeout: 600000 };
  if (keyRef) settings.apiKey = keyRef;
  const models = {};
  if (id) models[id] = { name: id, capabilities: { tools: true, input: ['text'], output: ['text'] } };
  return { name: `Your own AI (${name || 'provider'})`, package: OWN_PACKAGES[k], settings, models };
}

module.exports = { CORE_MODELS, coreProvider, ownProvider, OWN_PROVIDER_ID, OWN_PACKAGES, cleanUrl };
