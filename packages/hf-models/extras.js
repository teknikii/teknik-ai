'use strict';
// Voice and image extras, shared by the installer picker, `teknik-core`, and the Teknik Core desktop app:
// which files each needs (Hugging Face repo + path + where it goes under the models folder), their sizes,
// where the server binaries come from, and what is already installed. Files already on this computer
// (any known models folder) are found by name and size and reused, never downloaded twice.
const fs = require('fs');
const path = require('path');

const VOICE = {
  name: 'Voice', label: 'Voice (Whisper + Kokoro)', what: 'talk and listen; runs on the CPU',
  files: [
    { repo: 'ggerganov/whisper.cpp', path: 'ggml-large-v3-turbo-q5_0.bin', dest: 'whisper/ggml-large-v3-turbo-q5_0.bin', size: 574041195 },
  ],
  // Kokoro (text to speech) downloads its own ~330 MB of weights on first use.
  extraBytes: 330e6,
};
const IMAGE_MODELS = {
  zimage: { id: 'zimage', name: 'Z-Image Turbo', what: 'fast pictures, about 8 GB of GPU memory', vram: 8e9,
    files: [
      { repo: 'leejet/Z-Image-Turbo-GGUF', path: 'z_image_turbo-Q4_K.gguf', dest: 'image/z_image_turbo-Q4_K.gguf', size: 3.9e9 },
      { repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', path: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf', dest: 'image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', size: 2.5e9 },
      { repo: 'Comfy-Org/z_image_turbo', path: 'split_files/vae/ae.safetensors', dest: 'image/ae.safetensors', size: 0.33e9 },
    ] },
  chroma: { id: 'chroma', name: 'Chroma1-HD', what: 'uncensored, better people, slower, about 10 GB', vram: 10e9,
    files: [
      { repo: 'silveroxides/Chroma1-HD-GGUF', path: 'Chroma1-HD-Q4_K_M.gguf', dest: 'image/Chroma1-HD-Q4_K_M.gguf', size: 5.4e9 },
      { repo: 'city96/t5-v1_1-xxl-encoder-gguf', path: 't5-v1_1-xxl-encoder-Q5_K_M.gguf', dest: 'image/t5-v1_1-xxl-encoder-Q5_K_M.gguf', size: 3.4e9 },
      { repo: 'Comfy-Org/z_image_turbo', path: 'split_files/vae/ae.safetensors', dest: 'image/ae.safetensors', size: 0.33e9 },
    ] },
};
const bytesOf = (files) => files.reduce((a, f) => a + f.size, 0);
VOICE.size = bytesOf(VOICE.files) + VOICE.extraBytes;
for (const m of Object.values(IMAGE_MODELS)) m.size = bytesOf(m.files);

// Where a file of an extra already is, in any of `folders` (its usual place first, then by name anywhere
// up to 3 levels deep). Sizes are not checked for extras: Hugging Face sizes change with re-uploads.
function locate(file, folders) {
  for (const d of folders) { const p = path.join(d, file.dest); try { if (fs.statSync(p).size > 0) return p; } catch { /* next */ } }
  const name = path.basename(file.dest);
  const walk = (dir, depth) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of ents) if (e.isFile() && e.name === name) return path.join(dir, e.name);
    if (depth >= 3) return null;
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.')) { const r = walk(path.join(dir, e.name), depth + 1); if (r) return r; }
    return null;
  };
  for (const d of folders) { const r = walk(d, 0); if (r) return r; }
  return null;
}

// -> {voice, images, imageModel, chroma, zimage, files:{dest: abs}} ; `bins` optional {whisper, sd, tts} paths/flags
function installed(folders, bins = {}) {
  const files = {};
  const all = (list) => list.every((f) => { const p = locate(f, folders); if (p) files[f.dest] = p; return !!p; });
  const voiceModel = all(VOICE.files);
  const chroma = all(IMAGE_MODELS.chroma.files.slice(0, 1));
  const zimage = all(IMAGE_MODELS.zimage.files.slice(0, 1));
  const voice = voiceModel || !!bins.whisper || !!bins.tts;
  return { voice, images: chroma || zimage, imageModel: chroma ? 'chroma' : zimage ? 'zimage' : null, chroma, zimage,
    complete: { voice: voiceModel, chroma: all(IMAGE_MODELS.chroma.files), zimage: all(IMAGE_MODELS.zimage.files) }, files };
}

// What is left to download for a choice, after files already on this computer. -> [{...file, have}]
function plan({ voice, images, imageModel }, folders) {
  const want = [...(voice ? VOICE.files : []), ...(images ? IMAGE_MODELS[imageModel || 'zimage'].files : [])];
  const seen = new Set();
  return want.filter((f) => (seen.has(f.dest) ? false : seen.add(f.dest))).map((f) => ({ ...f, have: locate(f, folders) }));
}
const missingBytes = (choice, folders) => plan(choice, folders).filter((f) => !f.have).reduce((a, f) => a + f.size, 0);

// GitHub release assets for the voice and image servers on this platform (names as published by
// ggml-org/whisper.cpp and leejet/stable-diffusion.cpp; checked against the release listings 2026-12-20).
// null = no official build for this platform (availability() says why).
function whisperAssetRe(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return arch === 'arm64' ? /^whisper-bin-win-cpu-arm64\.zip$/ : /^whisper-bin-x64\.zip$/;
  if (platform === 'darwin') return null; // only an xcframework is published, no server
  if (platform === 'linux') return arch === 'arm64' ? /^whisper-bin-ubuntu-arm64\.tar\.gz$/ : /^whisper-bin-ubuntu-x64\.tar\.gz$/;
  return null;
}
// The image server uses Vulkan on Windows and Linux for every GPU maker (NVIDIA too: the CUDA builds need a
// separate 560 MB runtime), Metal on Apple Silicon, ROCm when that backend is chosen, and the CPU build otherwise.
function sdAssetRe(platform = process.platform, arch = process.arch, backend = 'vulkan') {
  if (platform === 'win32') {
    if (arch === 'arm64') return null;
    if (backend === 'rocm') return /-bin-win-rocm-[\d.]+-x64\.zip$/;
    if (backend === 'cpu') return /-bin-win-cpu-x64\.zip$/;
    return /-bin-win-vulkan-x64\.zip$/;
  }
  if (platform === 'darwin') return arch === 'arm64' ? /-bin-Darwin-macOS-[\d.]+-arm64\.zip$/ : null;
  if (platform === 'linux') {
    if (arch === 'arm64') return null;
    if (backend === 'rocm') return /-bin-Linux-Ubuntu-24\.04-x86_64-rocm-[\d.]+\.zip$/;
    if (backend === 'cpu') return /-bin-Linux-Ubuntu-24\.04-x86_64\.zip$/;
    return /Linux-Ubuntu-24\.04-x86_64-vulkan\.zip$/;
  }
  return null;
}
// Kokoro runs in Node on ONNX Runtime (onnxruntime-node ships builds for these).
const TTS_PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];

// What this computer can run, with a reason for anything it cannot. Never throws.
// opts: {systemWhisper: path of a whisper-server already installed (e.g. Homebrew), or null}
// -> {whisper:{ok, source:'release'|'system'|null, reason}, images:{ok, reason}, tts:{ok, reason}, voice:{ok, reason}}
function availability(platform = process.platform, arch = process.arch, backend = 'vulkan', opts = {}) {
  const os = { win32: 'Windows', darwin: 'macOS', linux: 'Linux', android: 'Android' }[platform] || platform;
  const cpu = arch === 'arm64' ? 'ARM' : 'x64';
  const whisper = whisperAssetRe(platform, arch)
    ? { ok: true, source: 'release', reason: null }
    : opts.systemWhisper ? { ok: true, source: 'system', reason: null, path: opts.systemWhisper }
      : { ok: false, source: null, reason: platform === 'darwin'
        ? 'whisper.cpp publishes no macOS server build. Install it with Homebrew (brew install whisper-cpp) and Teknik Core uses it.'
        : `whisper.cpp publishes no ${os} ${cpu} build.` };
  const images = sdAssetRe(platform, arch, backend)
    ? { ok: true, reason: null }
    : { ok: false, reason: platform === 'darwin' ? 'stable-diffusion.cpp publishes builds for Apple Silicon Macs only, not Intel Macs.' : `stable-diffusion.cpp publishes no ${os} build for ${cpu} computers.` };
  const tts = TTS_PLATFORMS.includes(`${platform}-${arch}`) ? { ok: true, reason: null } : { ok: false, reason: `Kokoro (ONNX Runtime) has no ${os} ${cpu} build.` };
  const voice = whisper.ok || tts.ok ? { ok: true, reason: !whisper.ok ? `Spoken replies only: ${whisper.reason}` : !tts.ok ? `Speech to text only: ${tts.reason}` : null }
    : { ok: false, reason: `${whisper.reason} ${tts.reason}` };
  return { whisper, images, tts, voice };
}

// llama-swap entries for the extras (same shape the installer writes). paths: {sd, whisper, tts, node, models, threads}
function swapEntries({ voice, speech, images, imageModel }, p, files) {
  const q = (s) => JSON.stringify(String(s));
  // Shared libraries next to the server: Linux needs LD_LIBRARY_PATH, macOS DYLD_LIBRARY_PATH; Windows finds DLLs beside the .exe.
  const platform = p.platform || process.platform;
  const libEnv = (bin) => (platform === 'win32' ? [] : ['    env:', `      - ${q(`${platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'}=${path.dirname(bin)}`)}`]);
  const f = (dest) => files[dest] || path.join(p.models, dest);
  const lines = []; const gpu = []; const cpu = [];
  if (images && p.sd) {
    const m = imageModel === 'chroma' ? 'chroma' : 'zimage';
    const need = IMAGE_MODELS[m].files.map((x) => f(x.dest));
    if (need.every((x) => fs.existsSync(x))) {
      gpu.push('image');
      const args = m === 'chroma'
        ? [`--diffusion-model ${q(need[0])}`, `--t5xxl ${q(need[1])}`, `--vae ${q(need[2])}`, '--cfg-scale 4.0 --steps 26 --sampling-method euler --vae-tiling --clip-on-cpu', p.chromaFlag || '']
        : [`--diffusion-model ${q(need[0])}`, `--llm ${q(need[1])}`, `--vae ${q(need[2])}`, '--cfg-scale 1.0 --steps 9 --sampling-method euler --vae-tiling'];
      lines.push('  "image":', '    proxy: http://127.0.0.1:${PORT}', '    checkEndpoint: /v1/models', ...libEnv(p.sd),
        `    cmd: ${q([q(p.sd), '--listen-ip 127.0.0.1 --listen-port ${PORT}', ...args].filter(Boolean).join(' '))}`);
    }
  }
  if (voice && p.whisper && fs.existsSync(f(VOICE.files[0].dest))) {
    cpu.push('whisper');
    lines.push('  "whisper":', '    proxy: http://127.0.0.1:${PORT}', ...libEnv(p.whisper),
      `    cmd: ${q(`${q(p.whisper)} --host 127.0.0.1 --port \${PORT} -m ${q(f(VOICE.files[0].dest))} --inference-path /v1/audio/transcriptions -t ${p.threads || 4}`)}`);
  }
  if ((speech === undefined ? voice : speech) && p.tts && p.node) {
    cpu.push('tts');
    lines.push('  "tts":', '    proxy: http://127.0.0.1:${PORT}', `    cmd: ${q(`${q(p.node)} ${q(p.tts)} --host 127.0.0.1 --port \${PORT} --cache ${q(path.join(p.models, 'kokoro'))}`)}`);
  }
  return { yaml: lines.join('\n'), gpu, cpu };
}

module.exports = { VOICE, IMAGE_MODELS, locate, installed, plan, missingBytes, whisperAssetRe, sdAssetRe, availability, TTS_PLATFORMS, swapEntries };
