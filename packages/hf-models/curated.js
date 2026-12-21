'use strict';
// "Recommended for you": a short, tested list per role. Everything else comes from searching Hugging Face.
// Shared by the Engine installer (computer/hf-pick.js) and Teknik Core for your computer (core-app).
// Sizes are bytes (decimal, as Hugging Face reports them); apps refresh size + sha256 from the HF API.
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
  { id: 'qwen3-1.7b', name: 'Qwen3 1.7B', blurb: 'Small enough for most phones; better answers than 0.6B.', layers: 28, ctx: 16384, roles: ['fast'],
    files: [{ repo: 'ggml-org/Qwen3-1.7B-GGUF', file: 'Qwen3-1.7B-Q4_K_M.gguf', size: 1.28 * GB }] },
  { id: 'qwen3-0.6b', name: 'Qwen3 0.6B', blurb: 'Tiny test model. Runs anywhere, answers are basic.', layers: 28, ctx: 8192, roles: ['fast'],
    files: [{ repo: 'ggml-org/Qwen3-0.6B-GGUF', file: 'Qwen3-0.6B-Q4_0.gguf', size: 0.43 * GB }] },
];

// Role names: the Engine serves 'main', 'coder' and 'fast' (shown to people as Main, Coder, Quick).
const ROLES = [
  { id: 'main', label: 'Main', what: 'everyday chat; vision models also read images', default: 'qwen3-vl-30b' },
  { id: 'coder', label: 'Coder', what: 'coding, for Teknik Code', default: 'qwen3-coder-30b' },
  { id: 'fast', label: 'Quick', what: 'fast short answers', default: 'gpt-oss-20b' },
];

const byId = (id) => CATALOG.find((m) => m.id === id) || null;
const modelBytes = (m) => m.files.filter((f) => !f.mmproj).reduce((a, f) => a + f.size, 0);
const totalBytes = (m) => m.files.reduce((a, f) => a + f.size, 0);
const forRole = (role) => CATALOG.filter((m) => m.roles.includes(role));

// A curated model as the descriptor hf-models' planFor() expects.
const descOf = (m) => ({ weights: modelBytes(m), mmproj: totalBytes(m) - modelBytes(m), layers: m.layers, moe: !!m.moe, kvLight: !!m.kvLight, ctx: m.ctx });

module.exports = { CATALOG, ROLES, byId, modelBytes, totalBytes, forRole, descOf, GB };
