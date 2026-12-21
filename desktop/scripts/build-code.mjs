// Bundles the Code view (desktop/code) into desktop/dist/code: what the desktop app ships at code/index.html,
// and what the browser test harness serves (scripts/serve-code.mjs). Run after copy-app.mjs, which clears dist/.
// node scripts/build-code.mjs [outDir] [--web]
// --web (WP-W1) builds the browser version Teknik Core serves at /code/ (default out: dist/code-web at the repo root,
// where core/static.js looks; TEKNIK_CODE_WEB_DIR points it elsewhere): the same
// sources with __CODE_TARGET__ = "web", so main.js uses the browser adapters (src/adapter-web.js), and the page links
// the web app's manifest so it installs as the same app.
// buildCode() is also used by the old editor app's farewell build (editor/scripts/build.mjs), which passes its own
// esbuild and node_modules because only editor/ has its packages installed in that CI job.
import { cpSync, mkdirSync, rmSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CODE_SRC = join(desktop, 'code');

export async function buildCode({ esbuild, target = 'desktop', outDir = target === 'web' ? join(desktop, '..', 'dist', 'code-web') : join(desktop, 'dist', 'code'), nodeModules = join(desktop, 'node_modules') } = {}) {
  if (!esbuild) esbuild = await import('esbuild');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(CODE_SRC, 'src', 'main.js')],
    bundle: true, format: 'esm', target: ['es2022'], minify: true, sourcemap: false,
    // packages/providers sits outside desktop/, so bare imports fall back to these node_modules.
    nodePaths: [nodeModules],
    outfile: join(outDir, 'main.js'), legalComments: 'external', logLevel: 'warning',
    ...(target === 'web' ? { define: { __CODE_TARGET__: '"web"' } } : {}),
  });
  if (target === 'web') {
    const html = readFileSync(join(CODE_SRC, 'index.html'), 'utf8')
      .replace('<link rel="icon"', '<link rel="manifest" href="/manifest.webmanifest">\n  <meta name="theme-color" content="#0d1f1c" media="(prefers-color-scheme: dark)">\n  <meta name="theme-color" content="#f4f7f6" media="(prefers-color-scheme: light)">\n  <link rel="icon"')
      .replace('content="width=device-width, initial-scale=1"', 'content="width=device-width, initial-scale=1, viewport-fit=cover"');
    writeFileSync(join(outDir, 'index.html'), html);
  } else copyFileSync(join(CODE_SRC, 'index.html'), join(outDir, 'index.html'));
  copyFileSync(join(CODE_SRC, 'styles.css'), join(outDir, 'styles.css'));
  copyFileSync(join(CODE_SRC, 'fold.css'), join(outDir, 'fold.css'));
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
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  const out = await buildCode({ target: args.includes('--web') ? 'web' : 'desktop', outDir: dir ? resolve(dir) : undefined });
  console.log(`built the Code view into ${out}`);
}
