'use strict';
// How many models a computer has, for the teknik command: the same rule as app/js/model-count.js (the app is ES
// modules, this is CommonJS; test/model-count.test.js keeps the two equal). A model is a model file in the
// computer's store (capabilities.installed), never a model server id: those also hold the roles and services.

const NOT_MODELS = new Set(['main', 'coder', 'quick', 'fast', 'vision', 'teknik', 'teknik-code', 'teknik-fast', 'image', 'whisper', 'tts']);

function computerModels(c) {
  if (!c || c.offline || c.online === false) return { count: 0, loaded: null };
  const inst = c.installed || (c.capabilities && c.capabilities.installed) || null;
  if (inst && Number.isInteger(inst.count)) return { count: inst.count, loaded: Number.isInteger(inst.loaded) ? inst.loaded : null };
  const ids = new Set((c.models || []).filter((id) => typeof id === 'string' && !NOT_MODELS.has(id)));
  return { count: ids.size, loaded: null };
}

function countModels(computers) {
  let count = 0; let loaded = 0; let known = true;
  for (const c of computers || []) {
    const m = computerModels(c);
    count += m.count;
    if (m.loaded === null) known = false; else loaded += m.loaded;
  }
  return { count, loaded: known && (computers || []).length ? loaded : null };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function modelsText({ count, loaded } = {}) {
  if (!count) return 'No models yet';
  const base = plural(count, 'model', 'models');
  if (loaded === null || loaded === undefined) return base;
  if (count === 1) return loaded ? `${base}, loaded` : base;
  return loaded ? `${base}, ${loaded} loaded` : base;
}

// The names to show for one computer: its model files, else (an old Engine) its model server ids without roles.
function modelNames(c) {
  const inst = c && (c.installed || (c.capabilities && c.capabilities.installed));
  if (inst && Array.isArray(inst.names)) return inst.names;
  return [...new Set(((c && c.models) || []).filter((id) => typeof id === 'string' && !NOT_MODELS.has(id)))];
}

module.exports = { computerModels, countModels, modelsText, modelNames, NOT_MODELS };
