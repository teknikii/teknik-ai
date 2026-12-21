'use strict';
// Finds the GPU and picks the llama.cpp build: vulkan (AMD/Intel), cuda (NVIDIA), metal (Apple Silicon) or cpu.
// Every probe is best effort and never throws; `sys` lets tests fake the file system and commands.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const realSys = {
  platform: process.platform, arch: process.arch,
  readFile: (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return null; } },
  readdir: (p) => { try { return fs.readdirSync(p); } catch { return []; } },
  run: (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return null; } },
  totalmem: () => os.totalmem(), freemem: () => os.freemem(), cpus: () => os.cpus(),
};

const GB = 1024 ** 3;

function linuxDrmCards(sys) {
  const out = [];
  for (const card of sys.readdir('/sys/class/drm').filter((n) => /^card\d+$/.test(n))) {
    const dev = `/sys/class/drm/${card}/device`;
    const vendor = sys.readFile(`${dev}/vendor`);
    if (!vendor) continue;
    const total = Number(sys.readFile(`${dev}/mem_info_vram_total`)) || 0;
    const used = Number(sys.readFile(`${dev}/mem_info_vram_used`)) || 0;
    let tempC = null;
    for (const h of sys.readdir(`${dev}/hwmon`)) {
      const t = Number(sys.readFile(`${dev}/hwmon/${h}/temp1_input`));
      if (t) { tempC = Math.round(t / 1000); break; }
    }
    const busy = Number(sys.readFile(`${dev}/gpu_busy_percent`));
    const name = (sys.readFile(`${dev}/product_name`) || '').trim();
    out.push({ card, vendor: vendor.toLowerCase(), vramTotal: total, vramUsed: used, tempC, busy: Number.isFinite(busy) ? busy : null, name });
  }
  return out;
}

function nvidia(sys) {
  const r = sys.run('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,temperature.gpu,utilization.gpu', '--format=csv,noheader,nounits']);
  if (!r) return null;
  const [name, total, used, temp, util] = r.split('\n')[0].split(',').map((x) => x.trim());
  if (!name) return null;
  return { name, vramTotal: Number(total) * 1024 * 1024, vramUsed: Number(used) * 1024 * 1024, tempC: Number(temp) || null, busy: Number(util) };
}

function windowsGpus(sys) {
  const r = sys.run('powershell', ['-NoProfile', '-Command',
    "Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.DriverDesc)|$($_.'HardwareInformation.qwMemorySize')\" }"]);
  if (!r) return [];
  return r.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => { const [name, mem] = l.split('|'); return { name, vramTotal: Number(mem) || 0 }; });
}

// -> {platform, arch, backend, gpu:{vendor,name,vramTotal}, ramTotal, cpuCores, note}
function detect(sys = realSys) {
  const base = { platform: sys.platform, arch: sys.arch, ramTotal: sys.totalmem(), cpuCores: sys.cpus().length, gpu: null, backend: 'cpu', note: '' };
  // A phone (Teknik Core on Android, docs/plans/android-core.md): memory is shared with the GPU and Android ends apps
  // that take too much, so the fit rule keeps more free (packages/hf-models/fit.js, phone). CPU first; the GPU
  // (Vulkan, OpenCL on Snapdragon) is a later step.
  if (sys.platform === 'android') return { ...base, phone: true, note: 'A phone shares its memory with everything it runs. Models run on the CPU.' };
  if (sys.platform === 'darwin') {
    if (sys.arch === 'arm64') return { ...base, backend: 'metal', gpu: { vendor: 'apple', name: 'Apple Silicon', vramTotal: Math.round(sys.totalmem() * 0.7) }, note: 'Apple Silicon shares memory between CPU and GPU; about 70% is usable for models.' };
    return { ...base, note: 'Intel Macs run models on the CPU.' };
  }
  const nv = nvidia(sys);
  if (nv) return { ...base, backend: 'cuda', gpu: { vendor: 'nvidia', name: nv.name, vramTotal: nv.vramTotal } };
  if (sys.platform === 'linux') {
    const cards = linuxDrmCards(sys).filter((c) => c.vendor === '0x1002' || c.vendor === '0x8086' || c.vendor === '0x10de');
    const best = cards.sort((a, b) => b.vramTotal - a.vramTotal)[0];
    if (best) {
      const vendor = best.vendor === '0x1002' ? 'amd' : best.vendor === '0x8086' ? 'intel' : 'nvidia';
      // NVIDIA without nvidia-smi means no proprietary driver: Vulkan via nouveau is not usable, use CPU.
      if (vendor === 'nvidia') return { ...base, note: 'NVIDIA GPU found but no NVIDIA driver (nvidia-smi); install the driver to use the GPU.' };
      return { ...base, backend: 'vulkan', gpu: { vendor, name: best.name || (vendor === 'amd' ? 'AMD Radeon' : 'Intel GPU'), vramTotal: best.vramTotal } };
    }
    return base;
  }
  if (sys.platform === 'win32') {
    const g = windowsGpus(sys).sort((a, b) => b.vramTotal - a.vramTotal)[0];
    if (g && /radeon|amd|intel|arc/i.test(g.name)) return { ...base, backend: 'vulkan', gpu: { vendor: /intel|arc/i.test(g.name) ? 'intel' : 'amd', name: g.name, vramTotal: g.vramTotal } };
    return base;
  }
  return base;
}

// Live numbers for the dashboard. -> {vramUsed, vramTotal, gpuTempC, gpuBusy, ramUsed, ramTotal}
function live(sys = realSys, hw = null) {
  const out = { vramUsed: null, vramTotal: hw && hw.gpu ? hw.gpu.vramTotal : null, gpuTempC: null, gpuBusy: null, ramUsed: sys.totalmem() - sys.freemem(), ramTotal: sys.totalmem() };
  const nv = (!hw || hw.backend === 'cuda') ? nvidia(sys) : null;
  if (nv) Object.assign(out, { vramUsed: nv.vramUsed, vramTotal: nv.vramTotal, gpuTempC: nv.tempC, gpuBusy: nv.busy });
  else if (sys.platform === 'linux') {
    const c = linuxDrmCards(sys).filter((x) => x.vramTotal).sort((a, b) => b.vramTotal - a.vramTotal)[0];
    if (c) Object.assign(out, { vramUsed: c.vramUsed, vramTotal: c.vramTotal, gpuTempC: c.tempC, gpuBusy: c.busy });
  }
  return out;
}

// Windows and macOS GPUs other than NVIDIA have no quick synchronous probe: their numbers come from
// performance counters (Windows) and ioreg (macOS), which take a second or two. A sampler refreshes them in
// the background and live() merges the last reading. Linux and NVIDIA keep the synchronous probe above.
function createLiveSampler(hw, { sys = null, gpumem = require('../../../packages/hf-models/gpumem'), every = 4000, platform = process.platform } = {}) {
  let last = null; let busy = false; let timer = null;
  const wanted = (platform === 'win32' || platform === 'darwin') && !(hw && hw.backend === 'cuda');
  const refresh = async () => {
    if (busy) return last; busy = true;
    try { last = await gpumem.liveStats(sys || gpumem.realSys, hw || {}); } catch { /* keep the last one */ } finally { busy = false; }
    return last;
  };
  return {
    wanted,
    refresh,
    start() { if (!wanted || timer) return this; refresh(); timer = setInterval(refresh, every); timer.unref(); return this; },
    stop() { if (timer) clearInterval(timer); timer = null; },
    get: () => last,
  };
}

// live() plus what a sampler knows; `unknown` lists what this computer cannot tell (shown as "not available").
function merged(base, sampled) {
  const out = { ...base };
  if (sampled) for (const k of ['vramUsed', 'vramTotal', 'gpuBusy', 'gpuTempC']) if (out[k] == null && sampled[k] != null) out[k] = sampled[k];
  if (sampled && sampled.source) out.source = sampled.source;
  out.unknown = ['vramUsed', 'gpuBusy', 'gpuTempC'].filter((k) => out[k] == null);
  return out;
}

module.exports = { detect, live, merged, createLiveSampler, realSys, GB, _linuxDrmCards: linuxDrmCards };
