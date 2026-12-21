// Teknik Core on Android (docs/plans/android-core.md AC1, docs/contracts.md section 47): puts everything the phone
// needs to run Teknik Core itself into the generated Android project, after `npm run android:init`.
//
//   node scripts/android-core.mjs fetch [--abis arm64-v8a,x86_64] [--swap <libllama-swap.so>] [--cache <dir>]
//     - Node.js: nodejs-mobile (pinned, sha256 checked) -> app/src/main/jniLibs/<abi>/libnode.so and its headers
//       -> app/src/main/cpp/node-include (the JNI shim, desktop/mobile/android/core/, is built against them)
//     - the model server, arm64 only: llama.cpp's own android-arm64 release (pinned, sha256 checked); llama-server
//       becomes jniLibs/arm64-v8a/libllama-server.so beside the libraries it needs (Android runs programs only from
//       the app's native library folder, and only files named lib*.so are put there)
//     - the model switcher: llama-swap built in CI for GOOS=android GOARCH=arm64 (--swap; pinned commit)
//     - Teknik Core: the same bundle as the desktop Core pack (prepare-core-pack.mjs buildBundle) as
//       assets/teknik-core.zip, with assets/teknik-core.json {version, sha256, size, files}; the app unpacks it when
//       the sha256 changes (CoreService.kt)
//   node scripts/android-core.mjs check-apk <apk> --abi arm64-v8a [--no-engine]
//     - fails unless the APK holds every piece (and each program's libraries); prints the sizes
//
// Downloads are checked against the sha256 below before anything is unpacked. Nothing here is committed: the
// project under src-tauri/gen is generated in CI.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync, statSync, mkdtempSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const DESKTOP = join(here, '..');

// ---------- pins ----------
export const NODEJS_MOBILE = {
  version: '18.20.4',
  url: 'https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/nodejs-mobile-v18.20.4-android.zip',
  sha256: 'bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af',
  size: 57287354,
};
export const LLAMA_CPP = {
  build: 'b13584',
  url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13584/llama-b13584-bin-android-arm64.tar.gz',
  sha256: '4eb6bf2dfec8889318b9c626d236dc1422c3935d79d394d4d0541e96bfc47de1',
  size: 88829219,
};
// Built from source in CI (apps.yml): git checkout of this commit (tag v285), then
// CGO_ENABLED=1 GOOS=android GOARCH=arm64 CC=<NDK clang> go build -o libllama-swap.so .
export const LLAMA_SWAP = { version: 'v285', repo: 'https://github.com/mostlygeek/llama-swap', commit: '8b453f3228aee98896e46feeb5b5e4f0230e43c5' };

// Node runs on both (arm64 phones; the x86_64 emulator of the smoke test). The model server is arm64 only.
export const ABIS = ['arm64-v8a', 'x86_64'];
export const ENGINE_ABI = 'arm64-v8a';
// What llama-server needs (its DT_NEEDED closure, checked by elfNeeded below) and the CPU back ends ggml picks
// from at start (one per ARM feature level, loaded by name from the program's own folder).
export const LLAMA_LIBS = ['libllama-server-impl.so', 'libllama-common.so', 'libmtmd.so', 'libllama.so', 'libggml.so', 'libggml-base.so'];
const CPU_BACKEND = /^libggml-cpu-android_[\w.]+\.so$/;
// Android's own libraries (never shipped). libc++_shared.so is NOT one of them: libnode.so needs it, and the JNI
// shim is built with ANDROID_STL=c++_shared so Gradle packages the NDK's copy.
export const SYSTEM_LIBS = ['libc.so', 'libm.so', 'libdl.so', 'liblog.so', 'libandroid.so', 'libz.so'];
export const ASSET_ZIP = 'teknik-core.zip';
export const ASSET_JSON = 'teknik-core.json';

// ---------- pure helpers (test/android-core-build.test.js) ----------

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The files to take from the llama.cpp release (names inside its folder) -> [{from, to}]. Throws when one is missing. */
export function llamaPlan(names) {
  const set = new Set(names);
  const out = [];
  if (!set.has('llama-server')) throw new Error('llama.cpp release: no llama-server');
  out.push({ from: 'llama-server', to: 'libllama-server.so' });
  for (const l of LLAMA_LIBS) { if (!set.has(l)) throw new Error(`llama.cpp release: no ${l}`); out.push({ from: l, to: l }); }
  const cpu = names.filter((n) => CPU_BACKEND.test(n)).sort();
  if (!cpu.length) throw new Error('llama.cpp release: no CPU back end (libggml-cpu-android_*.so)');
  for (const n of cpu) out.push({ from: n, to: n });
  return out;
}

/** DT_NEEDED names of a 64-bit little-endian ELF file (what the Android linker loads with it). */
export function elfNeeded(buf) {
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file');
  if (buf[4] !== 2 || buf[5] !== 1) throw new Error('not a 64-bit little-endian ELF file');
  const shoff = Number(buf.readBigUInt64LE(0x28));
  const shentsize = buf.readUInt16LE(0x3a); const shnum = buf.readUInt16LE(0x3c);
  const sec = (i) => { const o = shoff + i * shentsize; return { type: buf.readUInt32LE(o + 4), offset: Number(buf.readBigUInt64LE(o + 0x18)), size: Number(buf.readBigUInt64LE(o + 0x20)), link: buf.readUInt32LE(o + 0x28) }; };
  for (let i = 0; i < shnum; i++) {
    const s = sec(i);
    if (s.type !== 6) continue; // SHT_DYNAMIC
    const strtab = sec(s.link);
    const out = [];
    for (let o = s.offset; o + 16 <= s.offset + s.size; o += 16) {
      const tag = buf.readBigInt64LE(o);
      if (tag === 0n) break;
      if (tag !== 1n) continue; // DT_NEEDED
      const at = strtab.offset + Number(buf.readBigUInt64LE(o + 8));
      out.push(buf.toString('latin1', at, buf.indexOf(0, at)));
    }
    return out;
  }
  return [];
}

/** Every library the given files need that is neither among them nor Android's own. files: Map name -> Buffer. */
export function missingLibs(files) {
  const have = new Set(files.keys());
  const out = new Set();
  for (const [name, buf] of files) for (const n of elfNeeded(buf)) if (!have.has(n) && !SYSTEM_LIBS.includes(n)) out.add(`${n} (needed by ${name})`);
  return [...out];
}

/** The JNI function name for a Kotlin `external fun` (JNI's own escaping: _ -> _1). */
export function jniName(pkg, cls, method) {
  const esc = (s) => s.replace(/_/g, '_1');
  return `Java_${pkg.split('.').map(esc).join('_')}_${esc(cls)}_${esc(method)}`;
}

/** What an APK must hold for Teknik Core on `abi`. engine: the model server too (arm64). */
export function apkNeeds(abi, { engine = abi === ENGINE_ABI } = {}) {
  const lib = (n) => `lib/${abi}/${n}`;
  const need = [lib('libnode.so'), lib('libteknikcore.so'), lib('libc++_shared.so'), `assets/${ASSET_ZIP}`, `assets/${ASSET_JSON}`];
  if (engine) need.push(lib('libllama-server.so'), lib('libllama-swap.so'), ...LLAMA_LIBS.map(lib));
  return need;
}

/** -> {missing: [...], cpuBackends: n} for the APK's entry names. */
export function checkEntries(entries, abi, opts = {}) {
  const set = new Set(entries);
  const missing = apkNeeds(abi, opts).filter((n) => !set.has(n));
  const engine = opts.engine ?? abi === ENGINE_ABI;
  const cpuBackends = entries.filter((e) => e.startsWith(`lib/${abi}/`) && CPU_BACKEND.test(e.slice(`lib/${abi}/`.length))).length;
  if (engine && !cpuBackends) missing.push(`lib/${abi}/libggml-cpu-android_*.so`);
  return { missing, cpuBackends };
}

/** Entries of a zip file (an APK) from its central directory: [{name, size, csize}]. */
export function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  let n = buf.readUInt16LE(eocd + 10); let off = buf.readUInt32LE(eocd + 16);
  // ZIP64 (an APK over 4 GB never happens here; the field is checked so a broken file fails plainly)
  if (off === 0xffffffff) throw new Error('zip64 is not supported');
  const out = [];
  while (n-- > 0) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('bad zip central directory');
    const csize = buf.readUInt32LE(off + 20); const size = buf.readUInt32LE(off + 24);
    const nl = buf.readUInt16LE(off + 28); const xl = buf.readUInt16LE(off + 30); const cl = buf.readUInt16LE(off + 32);
    out.push({ name: buf.toString('utf8', off + 46, off + 46 + nl), size, csize });
    off += 46 + nl + xl + cl;
  }
  return out;
}

// ---------- the steps (CI) ----------

function opt(args, name, def) { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; }
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

async function download(pin, cache) {
  mkdirSync(cache, { recursive: true });
  const file = join(cache, pin.url.split('/').pop());
  if (!existsSync(file) || sha256(readFileSync(file)) !== pin.sha256) {
    const r = await fetch(pin.url, { redirect: 'follow' });
    if (!r.ok) throw new Error(`${pin.url}: HTTP ${r.status}`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  const got = sha256(readFileSync(file));
  if (got !== pin.sha256) { rmSync(file, { force: true }); throw new Error(`${pin.url}: sha256 ${got}, expected ${pin.sha256}`); }
  return file;
}

// The NDK's llvm-strip, when there is one: the downloads carry debug information (llama.cpp ~300 MB of it).
function stripper() {
  const ndk = process.env.NDK_HOME || process.env.ANDROID_NDK_HOME || process.env.ANDROID_NDK_LATEST_HOME;
  if (!ndk) return null;
  const f = join(ndk, 'toolchains', 'llvm', 'prebuilt', 'linux-x86_64', 'bin', 'llvm-strip');
  return existsSync(f) ? f : null;
}
function strip(file, all = false) {
  const s = stripper();
  if (s) execFileSync(s, [all ? '--strip-all' : '--strip-unneeded', file]);
}

export async function fetchAll({ project, abis = ABIS, swap = null, cache = join(homedir(), '.cache', 'teknik-android'), bundle = true } = {}) {
  const main = join(project, 'app', 'src', 'main');
  if (!existsSync(main)) throw new Error(`${main} does not exist: run npm run android:init first`);
  for (const a of abis) if (!ABIS.includes(a)) throw new Error(`unknown ABI ${a}`);
  const work = mkdtempSync(join(tmpdir(), 'teknik-android-core-'));
  const sizes = {};
  try {
    // Node.js
    const nm = await download(NODEJS_MOBILE, cache);
    const nmx = join(work, 'nodejs-mobile');
    execFileSync('unzip', ['-q', '-o', nm, ...abis.map((a) => `bin/${a}/libnode.so`), 'include/*', '-d', nmx]);
    rmSync(join(main, 'cpp', 'node-include'), { recursive: true, force: true });
    mkdirSync(join(main, 'cpp'), { recursive: true });
    execFileSync('cp', ['-R', join(nmx, 'include', 'node'), join(main, 'cpp', 'node-include')]);
    for (const a of abis) {
      const to = join(main, 'jniLibs', a);
      mkdirSync(to, { recursive: true });
      copyFileSync(join(nmx, 'bin', a, 'libnode.so'), join(to, 'libnode.so'));
      strip(join(to, 'libnode.so'));
      sizes[`${a}/libnode.so`] = statSync(join(to, 'libnode.so')).size;
    }
    // The model server (arm64)
    if (abis.includes(ENGINE_ABI)) {
      const lc = await download(LLAMA_CPP, cache);
      const lcx = join(work, 'llama');
      mkdirSync(lcx);
      execFileSync('tar', ['-xzf', lc, '-C', lcx]);
      const top = readdirSync(lcx).map((d) => join(lcx, d)).find((d) => statSync(d).isDirectory());
      if (!top) throw new Error('llama.cpp release: no folder inside');
      const to = join(main, 'jniLibs', ENGINE_ABI);
      const files = new Map();
      for (const { from, to: name } of llamaPlan(readdirSync(top))) {
        copyFileSync(join(top, from), join(to, name));
        chmodSync(join(to, name), 0o755);
        strip(join(to, name), name === 'libllama-server.so');
        files.set(name, readFileSync(join(to, name)));
        sizes[`${ENGINE_ABI}/${name}`] = statSync(join(to, name)).size;
      }
      if (!swap) throw new Error('--swap <libllama-swap.so> is needed for arm64 (built in CI with Go, see LLAMA_SWAP)');
      copyFileSync(resolve(swap), join(to, 'libllama-swap.so'));
      chmodSync(join(to, 'libllama-swap.so'), 0o755);
      files.set('libllama-swap.so', readFileSync(join(to, 'libllama-swap.so')));
      sizes[`${ENGINE_ABI}/libllama-swap.so`] = statSync(join(to, 'libllama-swap.so')).size;
      const missing = missingLibs(files);
      if (missing.length) throw new Error(`the model server would not start, libraries missing: ${missing.join(', ')}`);
    }
    // Teknik Core
    if (bundle) {
      const { buildBundle, appVersion } = await import('./prepare-core-pack.mjs');
      const { dir } = buildBundle(work);
      const assets = join(main, 'assets');
      mkdirSync(assets, { recursive: true });
      const zip = join(assets, ASSET_ZIP);
      rmSync(zip, { force: true });
      execFileSync('zip', ['-q', '-r', '-X', '-9', zip, 'teknik'], { cwd: dirname(dir) });
      const buf = readFileSync(zip);
      const count = Number(execFileSync('sh', ['-c', `find "${dir}" -type f | wc -l`], { encoding: 'utf8' }).trim());
      writeFileSync(join(assets, ASSET_JSON), `${JSON.stringify({ version: appVersion(), sha256: sha256(buf), size: buf.length, files: count })}\n`);
      sizes[`assets/${ASSET_ZIP}`] = buf.length;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return sizes;
}

export function checkApk(file, abi, opts = {}) {
  const entries = zipEntries(readFileSync(file));
  const r = checkEntries(entries.map((e) => e.name), abi, opts);
  const by = (pred) => entries.filter(pred).reduce((a, e) => ({ size: a.size + e.size, csize: a.csize + e.csize }), { size: 0, csize: 0 });
  const libs = by((e) => e.name.startsWith(`lib/${abi}/`));
  const core = by((e) => e.name === `assets/${ASSET_ZIP}`);
  return { ...r, total: statSync(file).size, libs, core, entries: entries.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === 'fetch') {
      const abis = opt(args, 'abis', ABIS.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
      const project = resolve(opt(args, 'project', join(DESKTOP, 'src-tauri', 'gen', 'android')));
      const sizes = await fetchAll({ project, abis, swap: opt(args, 'swap', null), cache: opt(args, 'cache', undefined), bundle: !args.includes('--no-bundle') });
      for (const [k, v] of Object.entries(sizes)) console.log(`${k}  ${mb(v)}`);
      console.log(`Teknik Core for Android ready (${abis.join(', ')}): Node ${NODEJS_MOBILE.version}${abis.includes(ENGINE_ABI) ? `, llama.cpp ${LLAMA_CPP.build}, llama-swap ${LLAMA_SWAP.version}` : ''}`);
    } else if (cmd === 'check-apk') {
      const file = args[0];
      const abi = opt(args, 'abi', ENGINE_ABI);
      const r = checkApk(file, abi, { engine: args.includes('--no-engine') ? false : abi === ENGINE_ABI });
      const line = `${file.split('/').pop()}: ${mb(r.total)}; native libraries (${abi}) ${mb(r.libs.size)} (${mb(r.libs.csize)} packed); Teknik Core ${mb(r.core.size)}; ${r.cpuBackends} CPU back ends`;
      if (r.missing.length) { console.log(`::error title=Teknik Core in the APK::missing ${r.missing.join(', ')}`); process.exit(1); }
      console.log(`::notice title=Teknik Core in the APK::${line}`);
    } else {
      console.error('usage: android-core.mjs fetch [--abis a,b] [--swap file] | check-apk <apk> --abi <abi> [--no-engine]');
      process.exit(1);
    }
  } catch (e) {
    console.error(`android-core: ${e.message}`);
    process.exit(1);
  }
}
