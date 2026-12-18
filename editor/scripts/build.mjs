// Bundles the editor web UI into web/dist (what Tauri ships, and what the browser test harness serves).
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(here, 'web');
const dist = join(web, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
await build({
  entryPoints: [join(web, 'src', 'main.js')],
  bundle: true, format: 'esm', target: ['es2022'], minify: true, sourcemap: false,
  outfile: join(dist, 'main.js'), legalComments: 'external', logLevel: 'warning',
});
copyFileSync(join(web, 'index.html'), join(dist, 'index.html'));
copyFileSync(join(web, 'styles.css'), join(dist, 'styles.css'));
copyFileSync(join(here, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), join(dist, 'xterm.css'));
cpSync(join(web, 'assets'), join(dist, 'assets'), { recursive: true });
console.log('built editor/web/dist');
