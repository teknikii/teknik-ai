'use strict';
// Model catalog, "does it fit" and the llama-server tuning (same math as home-pc/install.sh, generalized).
// Sizes are bytes (decimal, as Hugging Face reports them); the app refreshes size + sha256 from the HF API.
const GB = 1e9;

const CATALOG = [
  { id: 'qwen3-vl-30b', name: 'Qwen3 VL 30B', blurb: 'Main brain: strong all-rounder that reads images. Best on 16 GB GPUs.', vision: true, moe: true, layers: 48, ctx: 32768, roles: ['main'],
    files: [{ repo: 'unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF', file: 'Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf', size: 18.56 * GB }, { repo: 'unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF', file: 'mmproj-F16.gguf', size: 1.08 * GB, mmproj: true }] },
  { id: 'qwen3-coder-30b', name: 'Qwen3 Coder 30B', blurb: 'Coding agent model for Teknik Code.', moe: true, layers: 48, ctx: 65536, roles: ['coder'],
    files: [{ repo: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF', file: 'Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf', size: 18.56 * GB }] },
  { id: 'gpt-oss-20b', name: 'gpt-oss 20B', blurb: 'Fast helper with good tool use. Fits fully on a 16 GB GPU.', moe: true, layers: 24, ctx: 32768, roles: ['fast'], kvLight: true,
    files: [{ repo: 'ggml-org/gpt-oss-20b-GGUF', file: 'gpt-oss-20b-MXFP4.gguf', size: 12.11 * GB }] },
  { id: 'qwen3-vl-8b', name: 'Qwen3 VL 8B', blurb: 'Reads images; good main model for 8 GB GPUs.', vision: true, layers: 36, ctx: 16384, roles: ['main'],
    files: [{ repo: 'unsloth/Qwen3-VL-8B-Instruct-GGUF', file: 'Qwen3-VL-8B-Instruct-Q4_K_M.gguf', size: 5.03 * GB }, { repo: 'unsloth/Qwen3-VL-8B-Instruct-GGUF', file: 'mmproj-F16.gguf', size: 1.16 * GB, mmproj: true }] },
  { id: 'qwen3-8b', name: 'Qwen3 8B', blurb: 'Solid text model for 8 GB GPUs.', layers: 36, ctx: 16384, roles: ['main', 'coder'],
    files: [{ repo: 'unsloth/Qwen3-8B-GGUF', file: 'Qwen3-8B-Q4_K_M.gguf', size: 5.03 * GB }] },
  { id: 'qwen3-4b', name: 'Qwen3 4B', blurb: 'Small and quick; runs on most laptops.', layers: 36, ctx: 16384, roles: ['fast'],
    files: [{ repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', file: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf', size: 2.5 * GB }] },
  { id: 'qwen3-0.6b', name: 'Qwen3 0.6B', blurb: 'Tiny test model. Runs anywhere, answers are basic.', layers: 28, ctx: 8192, roles: ['fast'],
    files: [{ repo: 'ggml-org/Qwen3-0.6B-GGUF', file: 'Qwen3-0.6B-Q4_0.gguf', size: 0.43 * GB }] },
];

const byId = (id) => CATALOG.find((m) => m.id === id) || null;
const modelBytes = (m) => m.files.filter((f) => !f.mmproj).reduce((a, f) => a + f.size, 0);
const totalBytes = (m) => m.files.reduce((a, f) => a + f.size, 0);
// KV cache estimate with q8_0 cache: ~49 KB per token for these 30B MoE models, scaled by layer count.
const kvBytes = (m, ctx) => (m.kvLight ? 0.25 : 1) * ctx * 1024 * (m.layers / 48) * 49;
const OVERHEAD = 1.0 * GB;

// How the model runs on this machine. hw = hardware.detect() result.
// -> {fits:'gpu'|'partial'|'cpu'|'no', gpuBytes, ramBytes, nCpuMoe, ngl, ctx, label}
function plan(m, hw, opts = {}) {
  const ctx = opts.ctx || m.ctx;
  const weights = modelBytes(m);
  const mm = totalBytes(m) - weights;
  const need = weights + mm + kvBytes(m, ctx) + OVERHEAD;
  const vram = hw && hw.gpu && hw.backend !== 'cpu' ? hw.gpu.vramTotal : 0;
  const budget = vram * 0.92;
  const ram = hw ? hw.ramTotal : 0;
  const ramBudget = ram * 0.75;
  if (!vram) {
    if (need <= ramBudget) return { fits: 'cpu', gpuBytes: 0, ramBytes: need, nCpuMoe: 0, ngl: 0, ctx, label: 'Runs on the CPU (slower)' };
    return { fits: 'no', gpuBytes: 0, ramBytes: need, nCpuMoe: 0, ngl: 0, ctx, label: 'Too big for this computer' };
  }
  if (need <= budget) return { fits: 'gpu', gpuBytes: need, ramBytes: 0, nCpuMoe: 0, ngl: 99, ctx, label: 'Fits on your GPU' };
  const spill = need - budget;
  if (m.moe) {
    // Keep attention on the GPU and move whole layers of experts to RAM (llama.cpp --n-cpu-moe).
    const perLayer = (weights * 0.9) / m.layers;
    const nCpuMoe = Math.min(m.layers, Math.ceil(spill / perLayer));
    if (spill <= ramBudget) return { fits: 'partial', gpuBytes: budget, ramBytes: spill, nCpuMoe, ngl: 99, ctx, label: 'Runs on GPU + RAM (fast, MoE)' };
  } else if (spill <= ramBudget) {
    const ngl = Math.max(0, Math.floor(m.layers * (budget - mm - OVERHEAD) / (weights + kvBytes(m, ctx))));
    return { fits: 'partial', gpuBytes: budget, ramBytes: spill, nCpuMoe: 0, ngl, ctx, label: 'Runs on GPU + RAM (slower)' };
  }
  return { fits: 'no', gpuBytes: budget, ramBytes: spill, nCpuMoe: 0, ngl: 0, ctx, label: 'Too big for this computer' };
}

// Best default for a new user: the biggest "main" model that fits on the GPU (or partially for MoE), else a small one.
function recommend(hw) {
  const order = ['qwen3-vl-30b', 'qwen3-vl-8b', 'qwen3-8b', 'qwen3-4b', 'qwen3-0.6b'];
  for (const id of order) {
    const m = byId(id); const p = plan(m, hw);
    // MoE models stay fast with some experts in RAM, but only while the GPU holds most of the model.
    const mostlyOnGpu = p.fits === 'partial' && m.moe && p.gpuBytes >= 0.6 * (p.gpuBytes + p.ramBytes);
    if (p.fits === 'gpu' || mostlyOnGpu || (p.fits === 'cpu' && totalBytes(m) < 3 * GB)) return id;
  }
  return 'qwen3-0.6b';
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
