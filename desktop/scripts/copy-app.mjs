// Copies Teknik (the app, ../app, which holds the first-run sheet, Settings and Computers and models with This computer),
// packages/connect as connect-form.js (the address check the first-run sheet uses), the Quick ask page (quick/) and the
// redirects for the old start page and This computer addresses (redirect/: connect.html, computer/index.html) into
// dist/, which Tauri bundles. desktop/computer/ is the old Teknik Core tray app's page (core-app) and is not bundled.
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
cpSync(join(desktop, '..', 'packages', 'connect', 'index.js'), join(dist, 'connect-form.js'));
// RD2: the old start page and This computer are parts of the app now; their addresses only redirect there.
cpSync(join(desktop, 'redirect', 'redirect.js'), join(dist, 'redirect.js'));
cpSync(join(desktop, 'redirect', 'connect.html'), join(dist, 'connect.html'));
mkdirSync(join(dist, 'computer'), { recursive: true });
cpSync(join(desktop, 'redirect', 'computer.html'), join(dist, 'computer', 'index.html'));
cpSync(join(desktop, 'quick'), join(dist, 'quick'), { recursive: true }); // the Quick ask window (src/os/quick.rs)
// The Teknik sidebar for the bundled pages that open in the main window in place of the chat (Code, This computer).
cpSync(join(desktop, 'shell'), join(dist, 'shell'), { recursive: true });
console.log(`copied the app, Quick ask and the redirects into ${dist}`);
