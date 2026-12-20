// Copies Teknik (the app, ../app) plus the native start page into dist/, which Tauri bundles.
// Clears dist/ first, so the Code view (scripts/build-code.mjs, into dist/code/) is built after this: npm run prepare-app.
import { cpSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, '..');
const app = join(desktop, '..', 'app');
const dist = join(desktop, 'dist');
if (!existsSync(join(app, 'index.html'))) { console.error(`app not found at ${app}`); process.exit(1); }
if (existsSync(join(app, 'code'))) { console.error('app/code would clash with the Code view at dist/code'); process.exit(1); }
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(app, dist, { recursive: true, filter: (src) => !/[\\/]dev([\\/]|$)/.test(src.slice(app.length)) });
cpSync(join(desktop, 'connect'), dist, { recursive: true });
console.log(`copied app + start page into ${dist}`);
