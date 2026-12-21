'use strict';
// `teknik code` in own-AI mode (docs/plans/one-app.md 5.4): the OpenCode provider entry for the user's own provider
// and the Teknik plugin entry in local mode. The `teknik code` launcher (commands/code.js) merges both into
// opencode.json; this file only builds them, so the launcher and the tests share one definition.
//
// - The key is never written into opencode.json: the entry reads it with {file:<config dir>/provider.key}, the file
//   `teknik` keeps for the current own-AI profile (docs/contracts.md section 30).
// - The plugin runs with mode 'local' and `store` pointing at packages/local-store, so terminal sessions go into
//   the same history as `teknik chat`, with the same memories and instructions, and only teknik_remember /
//   teknik_recall are offered.
const path = require('path');
const { files, dirs } = require('../config');
const { storeModulePath, storeDir } = require('./index');

const { ownProvider, OWN_PROVIDER_ID: PROVIDER_ID, OWN_PACKAGES: PACKAGES } = require('../opencode-providers');

// profile: a resolved own-AI profile. Returns {providerId, provider, model, plugin} for opencode.json.
function opencodeLocal(profile, { env = process.env, pluginSpec } = {}) {
  const pv = profile.provider || {};
  const keyFile = files(env).providerKey;
  const hasKey = !!profile.provider_key;
  const provider = ownProvider({ kind: pv.kind, baseUrl: pv.base_url, model: pv.model, name: profile.name || pv.preset }, hasKey ? `{file:${tildeOf(keyFile)}}` : null);
  const options = { mode: 'local', store: storeModulePath(), dir: storeDir(env), mirror: true, tools: true, context: true, commands: true, websearch: false };
  return {
    providerId: PROVIDER_ID,
    provider,
    model: pv.model ? `${PROVIDER_ID}/${pv.model}` : null,
    plugin: pluginSpec ? { package: pluginSpec, options } : { options },
    keyFile: hasKey ? keyFile : null,
  };
}

// ~/.config/teknik/provider.key reads the same on every machine; another folder (TEKNIK_CONFIG_DIR) stays absolute.
function tildeOf(file) {
  const home = require('os').homedir();
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length).split(path.sep).join('/')}` : file;
}

module.exports = { opencodeLocal, PROVIDER_ID, PACKAGES, dataDir: (env) => dirs(env).data };
