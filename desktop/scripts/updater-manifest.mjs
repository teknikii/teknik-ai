// Writes the Tauri updater manifest (latest.json) for a release, from the renamed files in <dir>.
//   node desktop/scripts/updater-manifest.mjs out v0.8.0 --core-pack > out/latest.json   (Teknik, with its Core pack)
//   node desktop/scripts/updater-manifest.mjs out v0.8.0 TeknikCore > out/latest-core.json  (farewell Core app)
//   node desktop/scripts/updater-manifest.mjs out v0.8.0 TeknikCode > out/latest-code.json  (farewell editor)
// Installed desktop apps fetch https://github.com/teknikii/teknik-ai/releases/latest/download/latest.json,
// pick their platform entry, download the file and check its signature against the public key in
// tauri.conf.json before installing. Android has no updater (new APKs come from teknik.sh/download).
//
// --core-pack: Teknik also downloads core-pack.json (+ .sig) from the same folder as latest.json, and each
// TeknikCorePack-<target>.tar.gz at the relative url inside it (docs/contracts.md section 29). With this flag the
// script refuses to write latest.json unless <dir> holds that manifest and its signature, the manifest's version is
// this tag's version (the app refuses any other), every desktop target is listed, and each pack it names sits in
// <dir> with the listed size. The signature and sha256 are checked by `prepare-core-pack.mjs verify`.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const corePack = argv.includes('--core-pack');
const [dir, tag, prefix = 'Teknik'] = argv.filter((a) => a !== '--core-pack');
if (!dir || !tag) { console.error('usage: updater-manifest.mjs <dir> <tag> [prefix] [--core-pack]'); process.exit(1); }
const REPO = process.env.TEKNIK_REPO || 'teknikii/teknik-ai';
const url = (file) => `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/${file}`;
const sig = (file) => {
  const p = join(dir, `${file}.sig`);
  if (!existsSync(p)) throw new Error(`missing ${file}.sig`);
  return readFileSync(p, 'utf8').trim();
};
const entry = (file) => ({ signature: sig(file), url: url(file) });

const nsis = entry(`${prefix}-windows-x64-setup.exe`);
const msi = entry(`${prefix}-windows-x64.msi`);
const appimage = entry(`${prefix}-linux-x86_64.AppImage`);
const deb = entry(`${prefix}-linux-amd64.deb`);
const mac = entry(`${prefix}-macos-universal.app.tar.gz`);

// The updater looks for "{os}-{arch}-{installer}" first, then "{os}-{arch}".
const platforms = {
  'windows-x86_64': nsis,
  'windows-x86_64-nsis': nsis,
  'windows-x86_64-msi': msi,
  'linux-x86_64': appimage,
  'linux-x86_64-appimage': appimage,
  'linux-x86_64-deb': deb,
  'darwin-aarch64': mac,
  'darwin-x86_64': mac,
};

const manifest = {
  version: tag.replace(/^v/, ''),
  notes: `Teknik ${tag}. Release notes: https://github.com/${REPO}/releases/tag/${tag}`,
  pub_date: new Date().toISOString(),
  platforms,
};

if (corePack) {
  const fail = (msg) => { console.error(`updater-manifest: core pack: ${msg}`); process.exit(1); };
  const { TARGETS } = await import('./prepare-core-pack.mjs');
  const mPath = join(dir, 'core-pack.json');
  if (!existsSync(mPath)) fail(`missing ${mPath}`);
  if (!existsSync(`${mPath}.sig`)) fail(`missing ${mPath}.sig`);
  let m;
  try { m = JSON.parse(readFileSync(mPath, 'utf8')); } catch (e) { fail(`core-pack.json is not JSON (${e.message})`); }
  if (m.format !== 'teknik-core-pack' || m.schema !== 1) fail('core-pack.json is not a schema 1 teknik-core-pack manifest');
  if (m.version !== manifest.version) fail(`core-pack.json is for ${m.version}, this release is ${manifest.version}`);
  const files = m.files || {};
  for (const t of TARGETS) if (!files[t]) fail(`no pack for ${t}`);
  for (const [t, f] of Object.entries(files)) {
    const name = String(f.url || '');
    if (!/^TeknikCorePack-[a-z0-9_-]+\.tar\.gz$/.test(name)) fail(`${t}: url ${JSON.stringify(name)} is not a pack file in this release`);
    const p = join(dir, name);
    if (!existsSync(p)) fail(`${t}: ${name} is not in ${dir}`);
    if (statSync(p).size !== f.size) fail(`${t}: ${name} size does not match core-pack.json`);
  }
  console.error(`core-pack.json ${m.version}: ${Object.keys(files).length} packs next to latest.json`);
}

process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
