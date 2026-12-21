// Bundles the Code view (desktop/code) into desktop/dist/code: what the desktop app ships at code/index.html,
// and what the browser test harness serves (scripts/serve-code.mjs). Run after copy-app.mjs, which clears dist/.
// node scripts/build-code.mjs [outDir]
// buildCode() is also used by the old editor app's farewell build (editor/scripts/build.mjs), which passes its own
// esbuild and node_modules because only editor/ has its packages installed in that CI job.
import { cpSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CODE_SRC = join(desktop, 'code');

export async function buildCode({ esbuild, outDir = join(desktop, 'dist', 'code'), nodeModules = join(desktop, 'node_modules') } = {}) {
  if (!esbuild) esbuild = await import('esbuild');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(CODE_SRC, 'src', 'main.js')],
    bundle: true, format: 'esm', target: ['es2022'], minify: true, sourcemap: false,
    // packages/providers sits outside desktop/, so bare imports fall back to these node_modules.
    nodePaths: [nodeModules],
    outfile: join(outDir, 'main.js'), legalComments: 'external', logLevel: 'warning',
  });
  copyFileSync(join(CODE_SRC, 'index.html'), join(outDir, 'index.html'));
  copyFileSync(join(CODE_SRC, 'styles.css'), join(outDir, 'styles.css'));
  // The one Teknik look (app/tokens.css and its bundled font), next to the page so the Code view works on its own too.
  copyFileSync(join(desktop, '..', 'app', 'tokens.css'), join(outDir, 'tokens.css'));
  // The shared components (the approval card, the Open a project sheet, Waiting for you), the same file as the app's.
  copyFileSync(join(desktop, '..', 'app', 'components.css'), join(outDir, 'components.css'));
  cpSync(join(desktop, '..', 'app', 'fonts'), join(outDir, 'fonts'), { recursive: true });
  // The window frame (title bar controls in Teknik's main window), also next to the page.
  copyFileSync(join(desktop, 'shell', 'frame.js'), join(outDir, 'frame.js'));
  copyFileSync(join(desktop, 'shell', 'frame.css'), join(outDir, 'frame.css'));
  copyFileSync(join(nodeModules, '@xterm', 'xterm', 'css', 'xterm.css'), join(outDir, 'xterm.css'));
  cpSync(join(CODE_SRC, 'assets'), join(outDir, 'assets'), { recursive: true });
  return outDir;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const out = await buildCode({ outDir: process.argv[2] ? resolve(process.argv[2]) : undefined });
  console.log(`built the Code view into ${out}`);
}
