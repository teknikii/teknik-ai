// Downloads the pinned Node.js runtime for a target and places it where Tauri expects the sidecar:
// src-tauri/binaries/node-<target triple>[.exe]. The archive is checked against nodejs.org's SHASUMS256.txt.
//   node scripts/fetch-node.mjs <target-triple>
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

export const NODE_VERSION = 'v20.20.2';
const TARGETS = {
  'x86_64-unknown-linux-gnu': ['linux-x64', 'tar.xz'],
  'aarch64-unknown-linux-gnu': ['linux-arm64', 'tar.xz'],
  'x86_64-pc-windows-msvc': ['win-x64', 'zip'],
  'aarch64-apple-darwin': ['darwin-arm64', 'tar.gz'],
  'x86_64-apple-darwin': ['darwin-x64', 'tar.gz'],
};

const triple = process.argv[2];
if (!TARGETS[triple]) { console.error(`usage: fetch-node.mjs <${Object.keys(TARGETS).join('|')}>`); process.exit(1); }
const [plat, ext] = TARGETS[triple];
const name = `node-${NODE_VERSION}-${plat}`;
const base = `https://nodejs.org/dist/${NODE_VERSION}`;
const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
const want = sums.split('\n').find((l) => l.endsWith(`  ${name}.${ext}`))?.split(/\s+/)[0];
if (!want) throw new Error(`no checksum for ${name}.${ext}`);
const buf = Buffer.from(await (await fetch(`${base}/${name}.${ext}`)).arrayBuffer());
const got = createHash('sha256').update(buf).digest('hex');
if (got !== want) throw new Error(`checksum mismatch for ${name}.${ext}: ${got} != ${want}`);
const tmp = join(tmpdir(), `teknik-node-${process.pid}`);
rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });
const archive = join(tmp, `${name}.${ext}`);
writeFileSync(archive, buf);
// Windows: use the system bsdtar (handles .zip and C:\ paths); Git's GNU tar reads "C:" as a remote host.
const tarBin = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
execFileSync(tarBin, ['-xf', archive, '-C', tmp]);
const exe = plat.startsWith('win') ? join(tmp, name, 'node.exe') : join(tmp, name, 'bin', 'node');
if (!existsSync(exe)) throw new Error(`node binary not found in ${name}`);
const here = dirname(fileURLToPath(import.meta.url));
const dest = join(here, '..', 'src-tauri', 'binaries', `node-${triple}${plat.startsWith('win') ? '.exe' : ''}`);
mkdirSync(dirname(dest), { recursive: true });
writeFileSync(dest, readFileSync(exe));
if (!plat.startsWith('win')) chmodSync(dest, 0o755);
rmSync(tmp, { recursive: true, force: true });
console.log(`node ${NODE_VERSION} for ${triple} -> ${dest} (sha256 ok)`);
