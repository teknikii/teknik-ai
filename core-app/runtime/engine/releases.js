'use strict';
// Which llama.cpp and llama-swap builds to download for this computer, from their GitHub releases.
// GitHub gives each asset a sha256 "digest"; Hugging Face gives each model file its sha256 (lfs.oid).
const GH = process.env.TEKNIK_GH_API || 'https://api.github.com';
const HF = process.env.TEKNIK_HF || 'https://huggingface.co';
// API first; github.com pages when the API refuses (rate limit).
const ghr = require('../../../packages/hf-models/gh-releases');

async function json(url) {
  const r = await fetch(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'TeknikCore/0.1' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
const digestOf = (a) => (a.digest && a.digest.startsWith('sha256:') ? a.digest.slice(7) : null);

// llama.cpp asset name for platform/arch/backend (names as published by ggml-org/llama.cpp).
function llamaAssetName(tag, platform, arch, backend) {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  if (platform === 'darwin') return `llama-${tag}-bin-macos-${a}.tar.gz`;
  if (platform === 'win32') {
    if (backend === 'cuda') return `llama-${tag}-bin-win-cuda-12.4-${a}.zip`;
    if (backend === 'vulkan') return `llama-${tag}-bin-win-vulkan-${a}.zip`;
    return `llama-${tag}-bin-win-cpu-${a}.zip`;
  }
  if (backend === 'cuda') return `llama-${tag}-bin-ubuntu-cuda-12.8-${a}.tar.gz`;
  if (backend === 'vulkan') return `llama-${tag}-bin-ubuntu-vulkan-${a}.tar.gz`;
  return `llama-${tag}-bin-ubuntu-${a}.tar.gz`;
}

async function llamaCpp(platform, arch, backend) {
  const rels = await ghr.listReleases('ggml-org/llama.cpp', { n: 10, reposBase: `${GH.replace(/\/+$/, '')}/repos` });
  for (const rel of rels) {
    if (!/^b\d+$/.test(rel.tag_name)) continue;
    const name = llamaAssetName(rel.tag_name, platform, arch, backend);
    const asset = rel.assets.find((x) => x.name === name);
    if (!asset) continue;
    const extra = [];
    if (platform === 'win32' && backend === 'cuda') {
      const rt = rel.assets.find((x) => /^cudart-llama-bin-win-cuda-12\.4-x64\.zip$/.test(x.name));
      if (rt) extra.push({ url: rt.browser_download_url, name: rt.name, sha256: digestOf(rt), size: rt.size });
    }
    return { tag: rel.tag_name, url: asset.browser_download_url, name, sha256: digestOf(asset), size: asset.size, extra };
  }
  throw new Error(`no llama.cpp build found for ${platform}/${arch}/${backend}`);
}

async function llamaSwap(platform, arch) {
  const rel = await ghr.latestRelease('mostlygeek/llama-swap', { reposBase: `${GH.replace(/\/+$/, '')}/repos` });
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux';
  const a = arch === 'arm64' ? 'arm64' : 'amd64';
  const ver = rel.tag_name.replace(/^v/, '');
  const name = `llama-swap_${ver}_${os}_${a}.${os === 'windows' ? 'zip' : 'tar.gz'}`;
  const asset = rel.assets.find((x) => x.name === name);
  if (!asset) throw new Error(`no llama-swap build named ${name}`);
  return { tag: rel.tag_name, url: asset.browser_download_url, name, sha256: digestOf(asset), size: asset.size };
}

// Fresh size + sha256 for a model file from Hugging Face.
async function hfFile(repo, file) {
  const list = await json(`${HF}/api/models/${repo}/tree/main`);
  const f = list.find((x) => x.path === file);
  if (!f) throw new Error(`${file} not found in ${repo}`);
  return { url: `${HF}/${repo}/resolve/main/${encodeURIComponent(file)}?download=true`, size: f.size, sha256: f.lfs && f.lfs.oid ? f.lfs.oid : null };
}

// Latest release asset of `repo` whose name matches `re` (voice and image servers).
async function ghAsset(repo, re) {
  if (!re) throw new Error(`${repo} has no build for this computer`);
  const rels = await json(`${GH}/repos/${repo}/releases?per_page=10`);
  for (const rel of rels) { const a = rel.assets.find((x) => re.test(x.name)); if (a) return { tag: rel.tag_name, url: a.browser_download_url, name: a.name, sha256: digestOf(a), size: a.size }; }
  throw new Error(`no ${repo} build found for this computer`);
}

// npm, for installing Kokoro (text to speech) when this Node has no npm next to it (the app's bundled Node).
// Pinned with the registry's sha512 so a changed tarball is refused.
const NPM = { version: '10.9.2', url: 'https://registry.npmjs.org/npm/-/npm-10.9.2.tgz', integrity: 'sha512-iriPEPIkoMYUy3F6f3wwSZAU93E0Eg6cHwIR6jzzOXWSy+SD/rOODEs74cVONHKSx2obXtuUoyidVEhISrisgQ==' };

module.exports = { llamaCpp, llamaSwap, hfFile, llamaAssetName, ghAsset, NPM };
