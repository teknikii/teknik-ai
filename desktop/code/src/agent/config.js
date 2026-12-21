// The OpenCode config the Code view's agent runs with: the same provider entries `teknik code` writes
// (packages/cli/opencode-providers.js), passed through OPENCODE_CONFIG_CONTENT, with the key in the server's
// environment only (never in the config, never on disk). Pure, so Node tests and the real-OpenCode check use it too.
import providers from '../../../../packages/cli/opencode-providers.js';
import { opencodeRules } from '../../../../packages/permissions/index.js';

const { coreProvider, ownProvider, OWN_PROVIDER_ID, cleanUrl } = providers;

// The Teknik OpenCode plugin, as `teknik code` loads it. Only with a Teknik Core: it adds the Core's tools and
// context. History is saved by the Code view itself (contract section 27, source "editor"), so mirror is off.
export const PLUGIN_SPEC = 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin';

// Permission modes (docs/plans/permission-modes.md): OpenCode asks before every edit, command, web fetch and folder
// outside the project, and the panel answers each request by the mode (packages/permissions decide()): what the mode
// allows is answered "once" at once, what it refuses is rejected, the rest shows the approval card. Plan is OpenCode's
// read-only plan agent; every other mode is its build agent.
export const AGENTS = { ask: 'build', edits: 'build', auto: 'build', plan: 'plan', bypass: 'build' };
export const BUILD_RULES = opencodeRules('auto');

// setup: what aiSetup() returns. Returns {config, env, model} or null.
//   config: the object for OPENCODE_CONFIG_CONTENT
//   env: secrets for the server's environment only ({TEKNIK_API_KEY} or {TEKNIK_PROVIDER_KEY})
export function agentConfig(setup, { plugin = true, pluginSpec = PLUGIN_SPEC } = {}) {
  if (!setup) return null;
  const base = { $schema: 'https://opencode.ai/config.json', permissions: BUILD_RULES.slice() };
  if (setup.mode === 'core') {
    const core = cleanUrl(setup.core);
    const model = `teknik/${setup.model || 'coder'}`;
    const config = { ...base, providers: { teknik: coreProvider(core, '{env:TEKNIK_API_KEY}') }, model };
    if (plugin) config.plugins = ['-teknik', { package: pluginSpec, options: { core, keyEnv: 'TEKNIK_API_KEY', mirror: false, tools: true, context: true, commands: true, websearch: 'auto' } }];
    return { config, env: { TEKNIK_API_KEY: setup.key, TEKNIK_CORE: core }, model };
  }
  if (!setup.baseUrl || !setup.model) return null;
  const hasKey = !!setup.apiKey;
  const provider = ownProvider({ kind: setup.kind, baseUrl: setup.baseUrl, model: setup.model, name: setup.name }, hasKey ? '{env:TEKNIK_PROVIDER_KEY}' : null);
  const model = `${OWN_PROVIDER_ID}/${setup.model}`;
  return { config: { ...base, providers: { [OWN_PROVIDER_ID]: provider }, model }, env: hasKey ? { TEKNIK_PROVIDER_KEY: setup.apiKey } : {}, model };
}

// A fingerprint of what the server was started with, to know when a settings change needs a restart. Includes the
// key, which never leaves memory.
export const configKey = (c) => (c ? JSON.stringify([c.config, c.env]) : '');
