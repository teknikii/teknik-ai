// Farewell build of the old Teknik Code app: its web UI now lives in desktop/code (the Code view of Teknik).
// Bundles that source into editor/web/dist, where editor/src-tauri/tauri.conf.json expects it, using this
// folder's own esbuild and node_modules (the editor CI job installs only editor/). Deleted with editor/.
import * as esbuild from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCode } from '../../desktop/scripts/build-code.mjs';
const here = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = await buildCode({ esbuild, outDir: join(here, 'web', 'dist'), nodeModules: join(here, 'node_modules') });
console.log(`built the Code view from desktop/code into ${out}`);
