// Writes the Tauri updater manifest (latest.json) for a release, from the renamed files in <dir>.
//   node desktop/scripts/updater-manifest.mjs out v0.4.0 > out/latest.json
//   node desktop/scripts/updater-manifest.mjs out v0.4.0 TeknikCore > out/latest-core.json   (another app's files)
// Installed desktop apps fetch https://github.com/teknikii/teknik-ai/releases/latest/download/latest.json,
// pick their platform entry, download the file and check its signature against the public key in
// tauri.conf.json before installing. Android has no updater (new APKs come from teknik.sh/download).
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [dir, tag, prefix = 'Teknik'] = process.argv.slice(2);
if (!dir || !tag) { console.error('usage: updater-manifest.mjs <dir> <tag>'); process.exit(1); }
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
process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
