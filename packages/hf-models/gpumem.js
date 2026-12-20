'use strict';
// GPU memory, measured instead of estimated. Shared by Teknik Core for your computer and the headless Core.
//
//  - measureModels(): after llama-swap has loaded a model, how much GPU memory its llama-server process really
//    uses. NVIDIA: nvidia-smi per process. AMD/Intel on Linux: the DRM fdinfo of the process (the kernel's own
//    per-client accounting). Windows (any GPU): the "GPU Process Memory" performance counters (typeperf, no
//    native code). macOS: the process's resident memory (Apple GPUs share memory with the CPU, so this is
//    what the model takes).
//  - liveStats(): whole-GPU numbers for the dashboard where the sync Linux/NVIDIA probe has none: Windows
//    (performance counters) and macOS (IOAccelerator statistics from ioreg). Linux AMD stays in hardware.js
//    (sysfs).
// Every probe is best effort: it never throws, and returns null for anything it cannot tell.
const fs = require('fs');
const { execFile } = require('child_process');

const realSys = {
  platform: process.platform,
  readFile: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } },
  readdir: (p) => { try { return fs.readdirSync(p); } catch { return []; } },
  run: (cmd, args, { timeout = 8000 } = {}) => new Promise((resolve) => {
    try {
      execFile(cmd, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => resolve(err ? null : out));
    } catch { resolve(null); }
  }),
};

const UNIT = { '': 1, b: 1, kib: 1024, kb: 1024, mib: 1024 ** 2, mb: 1024 ** 2, gib: 1024 ** 3, gb: 1024 ** 3 };
const num = (v) => { const n = Number(String(v).trim()); return Number.isFinite(n) ? n : null; };

// ---------- processes ----------
// -> [{pid, ppid, cmd}] for every process (best effort)
async function processes(sys = realSys) {
  if (sys.platform === 'linux') {
    const out = [];
    for (const d of sys.readdir('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      const stat = sys.readFile(`/proc/${d}/stat`); if (!stat) continue;
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const cmd = (sys.readFile(`/proc/${d}/cmdline`) || '').split('\0').filter(Boolean).join(' ');
      out.push({ pid: Number(d), ppid: Number(after[1]), cmd });
    }
    return out;
  }
  if (sys.platform === 'darwin') {
    const r = await sys.run('ps', ['-axo', 'pid=,ppid=,command=']);
    if (!r) return [];
    return r.split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
  }
  if (sys.platform === 'win32') {
    const r = await sys.run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process -Filter "Name like \'%llama%\' or Name like \'%sd-server%\' or Name like \'%whisper%\'" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress']);
    if (!r) return [];
    let j; try { j = JSON.parse(r); } catch { return []; }
    return (Array.isArray(j) ? j : [j]).filter(Boolean).map((p) => ({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), cmd: String(p.CommandLine || '') }));
  }
  return [];
}

// Processes below rootPid (all of them when rootPid is null).
function descendants(list, rootPid) {
  if (!rootPid) return list;
  const kids = new Map(); for (const p of list) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const out = []; const todo = [rootPid]; const seen = new Set();
  while (todo.length) { const id = todo.pop(); if (seen.has(id)) continue; seen.add(id); for (const c of kids.get(id) || []) { out.push(c); todo.push(c.pid); } }
  return out;
}
const norm = (s) => String(s).replace(/\\/g, '/').replace(/"/g, '').toLowerCase();

// ---------- per process GPU memory ----------
async function nvidiaPerProcess(sys) {
  const r = await sys.run('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']);
  if (!r) return null;
  const map = new Map();
  for (const line of r.split('\n')) { const [pid, mib] = line.split(',').map((x) => x.trim()); const n = num(mib); if (pid && n !== null) map.set(Number(pid), n * 1024 * 1024); }
  return map;
}

// Linux DRM fdinfo: one entry per open GPU client of the process (amdgpu, xe, i915, nouveau...). Counted once
// per drm-client-id. Prefers resident VRAM, then the older amdgpu "drm-memory-vram", then total VRAM/local memory.
function drmFdinfo(sys, pid) {
  const clients = new Map();
  for (const fd of sys.readdir(`/proc/${pid}/fdinfo`)) {
    const t = sys.readFile(`/proc/${pid}/fdinfo/${fd}`);
    if (!t || !t.includes('drm-client-id')) continue;
    const id = (t.match(/^drm-client-id:\s*(\d+)/m) || [])[1];
    const keys = {};
    for (const m of t.matchAll(/^drm-(resident|memory|total)-(vram|local)(\d*):\s*(\d+)\s*([KMG]i?B)?\s*$/gim)) {
      const k = `${m[1].toLowerCase()}-${m[2].toLowerCase()}`;
      keys[k] = (keys[k] || 0) + Number(m[4]) * (UNIT[(m[5] || '').toLowerCase()] || 1);
    }
    const v = keys['resident-vram'] ?? keys['memory-vram'] ?? keys['total-vram'] ?? keys['resident-local'] ?? keys['total-local'];
    if (v !== undefined && id && !clients.has(id)) clients.set(id, v);
  }
  if (!clients.size) return null;
  return [...clients.values()].reduce((a, b) => a + b, 0);
}

// Windows: "\GPU Process Memory(pid_<pid>_luid_..._phys_N)\Dedicated Usage" summed over adapters (bytes).
async function windowsPerProcess(sys, pid) {
  const r = await sys.run('typeperf', [`\\GPU Process Memory(pid_${pid}_*)\\Dedicated Usage`, '-sc', '1']);
  return r ? sumTypeperf(r).total : null;
}
// typeperf CSV: a header row of counter paths, then a row of values (first column is the time).
// -> {total, columns:[{path, value}]}
function parseTypeperf(out) {
  const rows = String(out).split(/\r?\n/).filter((l) => l.startsWith('"'));
  if (rows.length < 2) return [];
  const cells = (l) => [...l.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const head = cells(rows[0]); const vals = cells(rows[rows.length - 1]);
  return head.slice(1).map((p, i) => ({ path: p, value: num(vals[i + 1]) })).filter((c) => c.value !== null);
}
function sumTypeperf(out) { const cols = parseTypeperf(out); return { total: cols.length ? cols.reduce((a, c) => a + c.value, 0) : null, columns: cols }; }

async function macRss(sys, pid) {
  const r = await sys.run('ps', ['-o', 'rss=', '-p', String(pid)]);
  const kb = r ? num(r) : null;
  return kb === null ? null : kb * 1024;
}

// GPU memory one process uses. hw: hardware.detect() result. -> {bytes, method} | null
async function processVram(pid, hw = {}, sys = realSys, cache = {}) {
  const vendor = hw.gpu && hw.gpu.vendor;
  if (vendor === 'nvidia' || hw.backend === 'cuda') {
    if (cache.nv === undefined) cache.nv = await nvidiaPerProcess(sys);
    const v = cache.nv && cache.nv.get(pid);
    if (v) return { bytes: v, method: 'nvidia-smi' };
  }
  if (sys.platform === 'linux') { const v = drmFdinfo(sys, pid); return v ? { bytes: v, method: 'drm-fdinfo' } : null; }
  if (sys.platform === 'win32') { const v = await windowsPerProcess(sys, pid); return v ? { bytes: v, method: 'windows-gpu-counters' } : null; }
  if (sys.platform === 'darwin') { const v = await macRss(sys, pid); return v ? { bytes: v, method: 'unified-memory' } : null; }
  return null;
}

// models: [{id, file}] (the model file path each llama-server was started with). rootPid: llama-swap's pid
// (null = look at every process, for a model server run by a service manager).
// -> {id: {bytes, method, pid}} for every model found running
async function measureModels({ models, rootPid = null, hw = {}, sys = realSys }) {
  const out = {};
  try {
    const procs = descendants(await processes(sys), rootPid).filter((p) => /llama-server/i.test(p.cmd));
    const cache = {};
    for (const m of models) {
      const f = norm(m.file);
      const p = procs.find((x) => norm(x.cmd).includes(f));
      if (!p) continue;
      const v = await processVram(p.pid, hw, sys, cache);
      if (v && v.bytes > 0) out[m.id] = { ...v, pid: p.pid };
    }
  } catch { /* best effort */ }
  return out;
}

// ---------- whole-GPU live numbers (Windows, macOS) ----------
// -> {vramUsed, vramTotal, gpuBusy, gpuTempC, source} with nulls for what is unknown
async function liveStats(sys = realSys, hw = {}) {
  const out = { vramUsed: null, vramTotal: hw.gpu ? hw.gpu.vramTotal || null : null, gpuBusy: null, gpuTempC: null, source: null };
  try {
    if (sys.platform === 'win32') {
      const r = await sys.run('typeperf', ['\\GPU Adapter Memory(*)\\Dedicated Usage', '\\GPU Engine(*engtype_3D)\\Utilization Percentage', '-sc', '1']);
      if (r) {
        const cols = parseTypeperf(r);
        const mem = cols.filter((c) => /GPU Adapter Memory/i.test(c.path)).map((c) => c.value);
        const busy = cols.filter((c) => /GPU Engine/i.test(c.path)).reduce((a, c) => a + c.value, 0);
        if (mem.length) out.vramUsed = Math.max(...mem); // the card with the most in use is the one models run on
        if (cols.some((c) => /GPU Engine/i.test(c.path))) out.gpuBusy = Math.min(100, Math.round(busy));
        out.source = 'windows-gpu-counters';
      }
    } else if (sys.platform === 'darwin') {
      const r = await sys.run('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']);
      if (r) {
        const busy = r.match(/"Device Utilization %"\s*=\s*(\d+)/); const used = r.match(/"In use system memory"\s*=\s*(\d+)/);
        if (busy) out.gpuBusy = Number(busy[1]);
        if (used) out.vramUsed = Number(used[1]);
        out.source = 'ioreg';
      }
    }
  } catch { /* best effort */ }
  return out;
}

module.exports = { realSys, processes, descendants, processVram, measureModels, liveStats, parseTypeperf, drmFdinfo };
