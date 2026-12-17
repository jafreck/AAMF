/**
 * Loader for the bundled TypeScript browser visualizer client script.
 *
 * Reads the prebuilt `dist/observability/visualizer-ui/client.bundle.js` when
 * fresh, or compiles `visualizer/src/main.ts` on-demand via `esbuild.buildSync`
 * (memoized by source/bundle mtime) when running directly from TypeScript source.
 *
 * @module observability/visualizer-ui/client
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

let cachedBundle: { readonly sourceMtimeMs: number; readonly bundleMtimeMs: number; readonly code: string } | null = null;

const SHARED_VISUALIZER_UI_SOURCES = [
  'src/observability/visualizer-ui/format.ts',
  'src/observability/visualizer-ui/convergence-format.ts',
  'src/observability/visualizer-ui/html/convergence-html.ts',
] as const;

interface EsbuildLike {
  buildSync(options: {
    readonly entryPoints: readonly string[];
    readonly bundle: boolean;
    readonly format: 'iife';
    readonly platform: 'browser';
    readonly target: readonly string[];
    readonly minify: boolean;
    readonly write: false;
  }): { readonly outputFiles: readonly { readonly text: string }[] };
}

export function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/gi, '<\\/$1');
}

export function resetVisualizerClientScriptCache(): void {
  cachedBundle = null;
}

export const clearVisualizerClientScriptCache = resetVisualizerClientScriptCache;

export interface ClientScriptSourcePaths {
  readonly bundlePath: string;
  readonly entryPath: string;
  readonly sourceInputs?: readonly string[];
}

export function resolveClientScriptPaths(baseDir = import.meta.dirname): ClientScriptSourcePaths {
  const repoRoot = resolve(baseDir, '../../..');
  const siblingBundle = resolve(baseDir, 'client.bundle.js');
  const distBundle = resolve(repoRoot, 'dist/observability/visualizer-ui/client.bundle.js');
  const entryPath = resolve(repoRoot, 'visualizer/src/main.ts');
  return {
    bundlePath: existsSync(siblingBundle) ? siblingBundle : distBundle,
    entryPath,
    sourceInputs: [
      resolve(repoRoot, 'visualizer/src'),
      ...SHARED_VISUALIZER_UI_SOURCES.map((relPath) => resolve(repoRoot, relPath)),
    ],
  };
}

export function newestSourceMtimeMs(dirsOrFiles: readonly string[]): number {
  let newest = 0;
  for (const targetPath of dirsOrFiles) {
    if (!existsSync(targetPath)) continue;
    const stats = statSync(targetPath);
    if (stats.isDirectory()) {
      for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
        const childPath = join(targetPath, entry.name);
        if (entry.isDirectory()) {
          newest = Math.max(newest, newestSourceMtimeMs([childPath]));
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
          newest = Math.max(newest, statSync(childPath).mtimeMs);
        }
      }
    } else if (stats.isFile()) {
      newest = Math.max(newest, stats.mtimeMs);
    }
  }
  return newest;
}

export function isPrebuiltFresh(bundlePath: string, entryPath: string, sourceInputs?: readonly string[]): boolean {
  if (!existsSync(bundlePath)) return false;
  const latestSourceMtime = newestSourceMtimeMs(sourceInputs ?? [dirname(entryPath)]);
  if (latestSourceMtime === 0) {
    return !existsSync(entryPath) || statSync(bundlePath).mtimeMs >= statSync(entryPath).mtimeMs;
  }
  return statSync(bundlePath).mtimeMs >= latestSourceMtime;
}

/** Return the self-contained browser JavaScript embedded inside `<script>`. */
export function renderVisualizerClientScript(paths?: ClientScriptSourcePaths): string {
  const resolved = paths ?? resolveClientScriptPaths();
  const { bundlePath, entryPath } = resolved;
  const sourceInputs = resolved.sourceInputs ?? [dirname(entryPath)];
  const sourceMtimeMs = newestSourceMtimeMs(sourceInputs);
  const bundleMtimeMs = existsSync(bundlePath) ? statSync(bundlePath).mtimeMs : 0;

  if (!paths && cachedBundle && cachedBundle.sourceMtimeMs === sourceMtimeMs && cachedBundle.bundleMtimeMs === bundleMtimeMs) {
    return cachedBundle.code;
  }

  let code: string;
  if (isPrebuiltFresh(bundlePath, entryPath, sourceInputs)) {
    code = escapeInlineScript(readFileSync(bundlePath, 'utf8'));
  } else {
    const esbuild = createRequire(import.meta.url)('esbuild') as EsbuildLike;
    const result = esbuild.buildSync({
      entryPoints: [entryPath], bundle: true, format: 'iife', platform: 'browser',
      target: ['es2022'], minify: false, write: false,
    });
    code = escapeInlineScript(result.outputFiles[0]?.text ?? '');
  }

  if (!paths) cachedBundle = { sourceMtimeMs, bundleMtimeMs, code };
  return code;
}
