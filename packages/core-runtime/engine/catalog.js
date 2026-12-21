'use strict';
// Model catalog, "does it fit" and the llama-server tuning (same math as computer/install.sh, generalized).
// Sizes are bytes (decimal, as Hugging Face reports them); the app refreshes size + sha256 from the HF API.
const GB = 1e9;

// The curated list and the fit math now live in packages/hf-models (shared with the Engine installer).
const hf = require('../../../packages/hf-models');
const curated = hf.curated;
const { CATALOG, byId, modelBytes, totalBytes } = curated;

// How the model runs on this machine. hw = hardware.detect() result. m = curated entry or a custom
// (Hugging Face) model {weights?, files, layers, moe, info, ctx}.
// -> {fits:'gpu'|'partial'|'cpu'|'no', gpuBytes, ramBytes, nCpuMoe, ngl, ctx, label}
function plan(m, hw, opts = {}) {
  const desc = m.desc || { ...curated.descOf(m), info: m.info || null };
  return hf.planFor(desc, hw, { ctx: opts.ctx || m.ctx });
}

// Best default for a new user: the Main model that fits easily (packages/hf-models/fit.js, the one rule the first-run
// sheet and the installer use). Never a model that only fits by spilling into RAM. Nothing fits: the tiny one.
function recommend(hw) {
  return require('../../../packages/hf-models/fit').safeDefaults(hw).main || 'qwen3-0.6b';
}

// llama-server arguments for a model (paths come from the model store).
function serverArgs(m, p, paths, overrides = {}) {
  const a = ['-m', paths.model];
  if (paths.mmproj) a.push('--mmproj', paths.mmproj);
  const ngl = overrides.ngl ?? p.ngl;
  const ncm = overrides.nCpuMoe ?? p.nCpuMoe;
  a.push('-ngl', String(ngl));
  if (ncm > 0) a.push('--n-cpu-moe', String(ncm));
  a.push('-c', String(overrides.ctx ?? p.ctx));
  if (ngl > 0 && !m.kvLight) a.push('-ctk', 'q8_0', '-ctv', 'q8_0');
  a.push('--jinja');
  return a;
}

module.exports = { CATALOG, byId, plan, recommend, serverArgs, modelBytes, totalBytes, GB };
