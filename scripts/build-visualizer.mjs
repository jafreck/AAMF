import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entryPoint = resolve(rootDir, 'visualizer/src/main.ts');
const outFile = resolve(rootDir, 'dist/observability/visualizer-ui/client.bundle.js');

const result = await build({
  entryPoints: [entryPoint],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  absWorkingDir: rootDir,
  sourcemap: process.argv.includes('--sourcemap') ? 'inline' : false,
  minify: false,
  write: false,
});

const output = result.outputFiles[0];
if (!output) {
  throw new Error('esbuild produced no output for visualizer client bundle');
}

const safeJs = output.text.replace(/<\/(script)/gi, '<\\/$1');
await mkdir(dirname(outFile), { recursive: true });
await writeFile(outFile, safeJs, 'utf8');
