// Copies Teknik (the app, ../app), the native start page (connect/ + packages/connect as connect-form.js) and the
// "This computer" pages (computer/, opened in the computer window) and the Quick ask page (quick/) into dist/, which Tauri bundles.
// Clears dist/ first, so the Code view (scripts/build-code.mjs, into dist/code/) is built after this: npm run prepare-app.
import { cpSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, '..');
const app = join(desktop, '..', 'app');
const dist = join(desktop, 'dist');
if (!existsSync(join(app, 'index.html'))) { console.error(`app not found at ${app}`); process.exit(1); }
for (const d of ['code', 'computer', 'shell', 'quick']) if (existsSync(join(app, d))) { console.error(`app/${d} would clash with dist/${d}`); process.exit(1); }
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(app, dist, { recursive: true, filter: (src) => !/[\\/]dev([\\/]|$)/.test(src.slice(app.length)) });
cpSync(join(desktop, 'connect'), dist, { recursive: true });
cpSync(join(desktop, '..', 'packages', 'connect', 'index.js'), join(dist, 'connect-form.js'));
cpSync(join(desktop, 'computer'), join(dist, 'computer'), { recursive: true });
cpSync(join(desktop, 'quick'), join(dist, 'quick'), { recursive: true }); // the Quick ask window (src/os/quick.rs)
// The Teknik sidebar for the bundled pages that open in the main window in place of the chat (Code, This computer).
cpSync(join(desktop, 'shell'), join(dist, 'shell'), { recursive: true });
console.log(`copied app, start page and This computer pages into ${dist}`);
