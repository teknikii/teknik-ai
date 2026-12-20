// Builds core-app/bundle/teknik: everything the Node runtime needs, copied from the repo, plus
// production node_modules. Run from core-app/: node scripts/prepare-bundle.mjs
import { cpSync, rmSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, '..');
const repo = join(app, '..');
const out = join(app, 'bundle', 'teknik');
rmSync(join(app, 'bundle'), { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const skip = (src) => /[\\/](dev|test|node_modules|\.git)([\\/]|$)/.test(src);
for (const d of ['core', 'app', 'packages', 'migrations', 'node']) cpSync(join(repo, d), join(out, d), { recursive: true, filter: (s) => !skip(s.slice(repo.length)) });
mkdirSync(join(out, 'core-app'), { recursive: true });
cpSync(join(app, 'runtime'), join(out, 'core-app', 'runtime'), { recursive: true });
copyFileSync(join(app, 'package.json'), join(out, 'core-app', 'package.json'));
for (const f of ['package.json', 'package-lock.json', 'LICENSE']) copyFileSync(join(repo, f), join(out, f));
// Kokoro text to speech server (installed with npm on first use of Voice; see engine/manager.js installTts).
mkdirSync(join(out, 'computer'), { recursive: true });
for (const f of ['teknik-tts.js', 'tts-package.json']) copyFileSync(join(repo, 'computer', f), join(out, 'computer', f));
// Production dependencies only (pg, ws, @electric-sql/pglite); all pure JavaScript/WebAssembly.
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: out, stdio: 'inherit', shell: process.platform === 'win32' });
if (!existsSync(join(out, 'node_modules', '@electric-sql', 'pglite'))) throw new Error('pglite missing from the bundle');
console.log(`bundle ready: ${out}`);
