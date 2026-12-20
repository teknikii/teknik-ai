// Downloads the pinned Node.js for one Core pack target and puts the binary where the pack expects it:
//   <out>/node/bin/node          (Linux, macOS)
//   <out>/node/node.exe          (Windows)
// The archive is checked against nodejs.org's SHASUMS256.txt before anything is unpacked.
//   node desktop/scripts/fetch-node.mjs <target> <out dir>
// Targets use the Tauri updater names (docs/contracts.md section 29): linux-x86_64, linux-aarch64,
// windows-x86_64, windows-aarch64, darwin-aarch64, darwin-x86_64.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

export const NODE_VERSION = '20.20.2';

// target -> [nodejs.org platform name, archive extension]
export const NODE_TARGETS = {
  'linux-x86_64': ['linux-x64', 'tar.xz'],
  'linux-aarch64': ['linux-arm64', 'tar.xz'],
  'windows-x86_64': ['win-x64', 'zip'],
  'windows-aarch64': ['win-arm64', 'zip'],
  'darwin-aarch64': ['darwin-arm64', 'tar.gz'],
  'darwin-x86_64': ['darwin-x64', 'tar.gz'],
};

export const isWindowsTarget = (target) => target.startsWith('windows-');

/** Where the Node binary sits inside a pack, relative to the pack root (forward slashes). */
export const nodePathInPack = (target) => (isWindowsTarget(target) ? 'node/node.exe' : 'node/bin/node');

/** Finds the expected sha256 of an archive in a SHASUMS256.txt body, or null. */
export function expectedSum(sums, file) {
  const line = String(sums).split('\n').find((l) => l.trim().endsWith(`  ${file}`));
  const sum = line ? line.trim().split(/\s+/)[0].toLowerCase() : null;
  return sum && /^[0-9a-f]{64}$/.test(sum) ? sum : null;
}

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/** Downloads, checks and places Node for `target` under `outDir`. Returns the binary's path. */
export async function fetchNode(target, outDir, { version = NODE_VERSION, base = `https://nodejs.org/dist/v${version}` } = {}) {
  if (!NODE_TARGETS[target]) throw new Error(`unknown target ${target}; use one of ${Object.keys(NODE_TARGETS).join(', ')}`);
  const [plat, ext] = NODE_TARGETS[target];
  const name = `node-v${version}-${plat}`;
  const want = expectedSum((await get(`${base}/SHASUMS256.txt`)).toString('utf8'), `${name}.${ext}`);
  if (!want) throw new Error(`no checksum for ${name}.${ext}`);
  const buf = await get(`${base}/${name}.${ext}`);
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== want) throw new Error(`checksum mismatch for ${name}.${ext}: ${got} != ${want}`);
  const tmp = mkdtempSync(join(tmpdir(), 'teknik-node-'));
  try {
    const archive = join(tmp, `${name}.${ext}`);
    writeFileSync(archive, buf);
    // Windows hosts: the system bsdtar handles .zip and C:\ paths (Git's GNU tar reads "C:" as a remote host).
    // Linux and macOS hosts: GNU tar or bsdtar; a .zip on Linux is unpacked with unzip.
    if (ext === 'zip' && process.platform !== 'win32') execFileSync('unzip', ['-q', archive, '-d', tmp]);
    else {
      const tarBin = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      execFileSync(tarBin, ['-xf', archive, '-C', tmp]);
    }
    const exe = isWindowsTarget(target) ? join(tmp, name, 'node.exe') : join(tmp, name, 'bin', 'node');
    if (!existsSync(exe)) throw new Error(`node binary not found in ${name}`);
    const dest = join(outDir, ...nodePathInPack(target).split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(exe));
    if (!isWindowsTarget(target)) chmodSync(dest, 0o755);
    return dest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [target, out] = process.argv.slice(2);
  if (!NODE_TARGETS[target] || !out) {
    console.error(`usage: fetch-node.mjs <${Object.keys(NODE_TARGETS).join('|')}> <out dir>`);
    process.exit(1);
  }
  const dest = await fetchNode(target, resolve(out));
  console.log(`node ${NODE_VERSION} for ${target} -> ${dest} (sha256 ok)`);
}
