// Builds the Teknik Core packs: the Core runtime the desktop app downloads only when its owner picks
// "Run Teknik Core on this computer" (docs/contracts.md section 29). CI only; runs on Linux.
//
//   node desktop/scripts/prepare-core-pack.mjs build --out <dir> [--targets linux-x86_64,...] [--work <dir>]
//     -> <dir>/TeknikCorePack-<target>.tar.gz for each target, and <dir>/core-pack.json (unsigned)
//   node desktop/scripts/prepare-core-pack.mjs verify --dir <dir> --pubkey <base64 key or @file> [--version X]
//     -> checks core-pack.json.sig (the way the app does, before reading any field), every size and sha256,
//        and each tarball's layout and pack.json
//
// Sign core-pack.json between the two with the updater key, so the app accepts it with the public key it
// already has (tauri.conf.json plugins.updater.pubkey):
//   npx tauri signer sign core-pack.json      (TAURI_SIGNING_PRIVATE_KEY / _PASSWORD in the environment)
//
// Tarball layout:
//   pack.json   {"format":"teknik-core-pack","version":...,"target":...,"node":...}
//   node/       node/bin/node, or node/node.exe on Windows (pinned Node, checked against nodejs.org's sums)
//   teknik/     the Core runtime bundle: core, app, packages (with packages/core-runtime), migrations, node,
//               the Kokoro helper files and production node_modules. Started as
//               node/bin/node teknik/packages/core-runtime/main.js
// Only plain files and folders go in: links are removed from the bundle (the app refuses a pack with links).
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { cpSync, rmSync, mkdirSync, existsSync, copyFileSync, readFileSync, writeFileSync, readdirSync, lstatSync, statSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { NODE_VERSION, NODE_TARGETS, fetchNode, nodePathInPack } from './fetch-node.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, '..', '..');

export const PACK_FORMAT = 'teknik-core-pack';
export const SCHEMA = 1;
export const TARGETS = Object.keys(NODE_TARGETS);
export const RUNTIME_MAIN = 'teknik/packages/core-runtime/main.js';
export const tarballName = (target) => `TeknikCorePack-${target}.tar.gz`;
export const TOP_LEVEL = ['pack.json', 'node', 'teknik'];

/** The desktop app's version (the pack version must equal it). */
export function appVersion(repo = REPO) {
  return JSON.parse(readFileSync(join(repo, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
}

export function packJson({ version, target, node = NODE_VERSION }) {
  return { format: PACK_FORMAT, version, target, node };
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Deletes every symbolic link under `dir` (npm's node_modules/.bin, mostly). Returns how many. */
export function removeLinks(dir) {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) { rmSync(p, { force: true }); n += 1; } else if (e.isDirectory()) n += removeLinks(p);
  }
  return n;
}

/** Throws if anything under `dir` is not a plain file or folder. */
export function assertPlain(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const st = lstatSync(p);
    if (st.isDirectory()) assertPlain(p);
    else if (!st.isFile()) throw new Error(`not a plain file: ${p}`);
  }
}

/** Builds <work>/teknik: everything the runtime needs, copied from the repo, plus production node_modules. */
export function buildBundle(work, { repo = REPO, install = true } = {}) {
  const out = join(work, 'teknik');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const skip = (src) => /[\\/](dev|test|node_modules|\.git)([\\/]|$)/.test(src);
  for (const d of ['core', 'app', 'packages', 'migrations', 'node']) {
    cpSync(join(repo, d), join(out, d), { recursive: true, filter: (s) => !skip(s.slice(repo.length)) });
  }
  if (!existsSync(join(out, 'packages', 'core-runtime', 'main.js'))) throw new Error('packages/core-runtime missing from the bundle');
  for (const f of ['package.json', 'package-lock.json', 'LICENSE']) copyFileSync(join(repo, f), join(out, f));
  // Kokoro text to speech server (installed with npm on first use of Voice; see engine/manager.js installTts).
  mkdirSync(join(out, 'computer'), { recursive: true });
  for (const f of ['teknik-tts.js', 'tts-package.json']) copyFileSync(join(repo, 'computer', f), join(out, 'computer', f));
  if (install) {
    // Production dependencies only (pg, ws, @electric-sql/pglite): pure JavaScript and WebAssembly, so one
    // install serves every target.
    execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: out, stdio: 'inherit' });
    if (!existsSync(join(out, 'node_modules', '@electric-sql', 'pglite'))) throw new Error('pglite missing from the bundle');
  }
  const links = removeLinks(out);
  assertPlain(out);
  return { dir: out, links };
}

/**
 * Writes <out>/TeknikCorePack-<target>.tar.gz from a bundle (`teknikDir`, the folder named teknik) and a folder
 * holding node/ (`nodeRoot`). Returns {file, sha256, size}.
 */
export function makePack({ target, version, node = NODE_VERSION, teknikDir, nodeRoot, out }) {
  if (!TARGETS.includes(target)) throw new Error(`unknown target ${target}`);
  if (!existsSync(join(nodeRoot, ...nodePathInPack(target).split('/')))) throw new Error(`no ${nodePathInPack(target)} in ${nodeRoot}`);
  if (!teknikDir.endsWith(`${sep}teknik`) && !teknikDir.endsWith('/teknik')) throw new Error('teknikDir must be a folder named teknik');
  assertPlain(teknikDir);
  assertPlain(join(nodeRoot, 'node'));
  const stage = mkdtempSync(join(tmpdir(), 'teknik-pack-'));
  try {
    writeFileSync(join(stage, 'pack.json'), `${JSON.stringify(packJson({ version, target, node }))}\n`);
    mkdirSync(out, { recursive: true });
    const file = join(out, tarballName(target));
    rmSync(file, { force: true });
    // GNU tar: sorted names, no owner names, so the same input gives the same entries.
    execFileSync('tar', ['--sort=name', '--owner=0', '--group=0', '--numeric-owner', '--format=gnu', '-czf', file,
      '-C', stage, 'pack.json', '-C', nodeRoot, 'node', '-C', dirname(teknikDir), 'teknik']);
    return { file, sha256: sha256File(file), size: statSync(file).size };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** The manifest object. `files` maps target -> {sha256, size}; urls are relative to the manifest. */
export function buildManifest({ version, node = NODE_VERSION, pubDate = new Date(), files }) {
  const out = {};
  for (const t of Object.keys(files).sort()) {
    if (!TARGETS.includes(t)) throw new Error(`unknown target ${t}`);
    const f = files[t];
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`bad sha256 for ${t}`);
    if (!Number.isSafeInteger(f.size) || f.size <= 0) throw new Error(`bad size for ${t}`);
    out[t] = { url: f.url || tarballName(t), sha256: f.sha256, size: f.size };
  }
  const pub_date = (pubDate instanceof Date ? pubDate : new Date(pubDate)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { format: PACK_FORMAT, schema: SCHEMA, version, pub_date, node, files: out };
}

// ---------- verification (mirrors desktop/src-tauri/src/core_here/pack.rs) ----------

const b64text = (s, what) => {
  const t = Buffer.from(String(s).trim(), 'base64').toString('utf8');
  if (!t.includes('\n')) throw new Error(`${what} is not a base64 minisign file`);
  return t;
};

/**
 * Checks a minisign signature the way minisign-verify does (with legacy "Ed" signatures allowed, as the Tauri
 * updater allows them). `sigB64` and `pubB64` are base64 of the .sig and .pub file text (the Tauri forms).
 */
export function verifyMinisign(data, sigB64, pubB64) {
  const pubLines = b64text(pubB64, 'public key').split('\n').map((l) => l.trim()).filter(Boolean);
  const pk = Buffer.from(pubLines[1] || '', 'base64');
  if (pk.length !== 42 || pk.subarray(0, 2).toString() !== 'Ed') throw new Error('unsupported public key');
  const lines = b64text(sigB64, 'signature').split('\n').map((l) => l.replace(/\r$/, ''));
  if (!lines[0].startsWith('untrusted comment: ')) throw new Error('signature: no untrusted comment');
  const sig = Buffer.from(lines[1] || '', 'base64');
  if (sig.length !== 74) throw new Error('signature: bad length');
  const alg = sig.subarray(0, 2).toString();
  if (alg !== 'Ed' && alg !== 'ED') throw new Error('signature: unknown algorithm');
  if (!sig.subarray(2, 10).equals(pk.subarray(2, 10))) throw new Error('signature: made with another key');
  if (!(lines[2] || '').startsWith('trusted comment: ')) throw new Error('signature: no trusted comment');
  const trusted = lines[2].slice('trusted comment: '.length);
  const global = Buffer.from(lines[3] || '', 'base64');
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pk.subarray(10).toString('base64url') }, format: 'jwk' });
  const msg = alg === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  if (!edVerify(null, msg, key, sig.subarray(10))) throw new Error('signature does not match');
  if (global.length !== 64 || !edVerify(null, Buffer.concat([sig.subarray(10), Buffer.from(trusted, 'utf8')]), key, global)) {
    throw new Error('signature: trusted comment does not match');
  }
  return true;
}

/** Signature first, then the fields. Returns the manifest. Same rules and messages as pack.rs. */
export function checkManifest(bytes, sigB64, pubB64, version) {
  verifyMinisign(bytes, sigB64, pubB64);
  const m = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (m.format !== PACK_FORMAT) throw new Error('This is not a Teknik Core pack manifest');
  if (m.schema !== SCHEMA) throw new Error('This Teknik Core pack needs a newer Teknik');
  if (m.version !== version) throw new Error(`This Teknik Core pack is for version ${m.version}; this app is ${version}`);
  if (!m.files || typeof m.files !== 'object') throw new Error('The Teknik Core pack manifest lists no files');
  for (const [t, f] of Object.entries(m.files)) {
    if (!f || typeof f.url !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size <= 0) throw new Error(`bad entry for ${t}`);
    const abs = /^[a-z][a-z0-9+.-]*:/i.test(f.url);
    if (abs ? !f.url.startsWith('https://') : (f.url.startsWith('/') || f.url.startsWith('\\') || f.url.includes('..'))) throw new Error(`refused address for ${t}: ${f.url}`);
  }
  return m;
}

/** Lists a tarball's entries as "type path" (type: - file, d folder, l link, h hard link, ...). */
export function listTarball(file) {
  return execFileSync('tar', ['-tvzf', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n').filter(Boolean)
    .map((l) => { const parts = l.split(/\s+/); return { type: l[0], path: parts.slice(5).join(' ').replace(/ -> .*$/, '').replace(/ link to .*$/, '') }; });
}

/** Checks one tarball's layout (no links or devices, only pack.json, node/, teknik/) and its pack.json. */
export function checkTarball(file, { version, target }) {
  const entries = listTarball(file);
  for (const e of entries) {
    if (e.type !== '-' && e.type !== 'd') throw new Error(`${file}: not a plain file or folder: ${e.path}`);
    const p = e.path.replace(/^\.\//, '');
    if (p.startsWith('/') || p.split('/').includes('..')) throw new Error(`${file}: unsafe path ${e.path}`);
    if (!TOP_LEVEL.includes(p.split('/')[0])) throw new Error(`${file}: unexpected ${e.path}`);
  }
  const names = new Set(entries.map((e) => e.path.replace(/^\.\//, '').replace(/\/$/, '')));
  for (const need of ['pack.json', nodePathInPack(target), RUNTIME_MAIN]) if (!names.has(need)) throw new Error(`${file}: missing ${need}`);
  const pj = JSON.parse(execFileSync('tar', ['-xzOf', file, 'pack.json'], { encoding: 'utf8' }));
  const want = packJson({ version, target, node: pj.node });
  if (pj.format !== want.format || pj.version !== version || pj.target !== target) throw new Error(`${file}: pack.json does not match (${JSON.stringify(pj)})`);
  return entries.length;
}

// ---------- command line ----------

function opt(args, name, def) { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; }

async function cmdBuild(args) {
  const out = resolve(opt(args, 'out', 'core-pack'));
  const targets = (opt(args, 'targets', TARGETS.join(','))).split(',').map((s) => s.trim()).filter(Boolean);
  for (const t of targets) if (!TARGETS.includes(t)) throw new Error(`unknown target ${t}`);
  const version = appVersion();
  const rootVersion = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
  if (rootVersion !== version) throw new Error(`package.json is ${rootVersion} but the app is ${version}; the pack version must equal the app version`);
  const work = resolve(opt(args, 'work', mkdtempSync(join(tmpdir(), 'teknik-core-pack-'))));
  mkdirSync(work, { recursive: true });
  const { dir, links } = buildBundle(work);
  console.log(`bundle ready: ${dir} (${links} links removed)`);
  const files = {};
  for (const t of targets) {
    const nodeRoot = join(work, `node-${t}`);
    rmSync(nodeRoot, { recursive: true, force: true });
    await fetchNode(t, nodeRoot);
    const p = makePack({ target: t, version, teknikDir: dir, nodeRoot, out });
    files[t] = { sha256: p.sha256, size: p.size };
    console.log(`${tarballName(t)}  ${(p.size / 1048576).toFixed(1)} MB  sha256 ${p.sha256}`);
  }
  const manifest = buildManifest({ version, files });
  writeFileSync(join(out, 'core-pack.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`core-pack.json written for ${version} (${targets.length} targets); sign it next`);
}

function cmdVerify(args) {
  const dir = resolve(opt(args, 'dir', 'core-pack'));
  let pub = opt(args, 'pubkey');
  if (!pub) throw new Error('--pubkey <base64 key or @file> is required');
  if (pub.startsWith('@')) pub = readFileSync(pub.slice(1), 'utf8');
  const version = opt(args, 'version', appVersion());
  const bytes = readFileSync(join(dir, 'core-pack.json'));
  const m = checkManifest(bytes, readFileSync(join(dir, 'core-pack.json.sig'), 'utf8'), pub, version);
  for (const [t, f] of Object.entries(m.files)) {
    const file = join(dir, f.url);
    if (statSync(file).size !== f.size) throw new Error(`${f.url}: size does not match the manifest`);
    if (sha256File(file) !== f.sha256) throw new Error(`${f.url}: sha256 does not match the manifest`);
    const n = checkTarball(file, { version, target: t });
    console.log(`${f.url}: ok (${n} entries)`);
  }
  console.log(`core-pack.json ${m.version}: signature ok, ${Object.keys(m.files).length} packs ok`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === 'build') await cmdBuild(args);
    else if (cmd === 'verify') cmdVerify(args);
    else { console.error('usage: prepare-core-pack.mjs build --out <dir> [--targets a,b] | verify --dir <dir> --pubkey <key|@file>'); process.exit(1); }
  } catch (e) {
    console.error(`prepare-core-pack: ${e.message}`);
    process.exit(1);
  }
}
