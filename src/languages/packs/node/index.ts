import { definePack, quoteShellArg } from '../shared.ts';
import { oxlintBinPath, oxlintReadableRoots } from './checks.ts';
import { npmManifest } from './manifest.ts';
import { jestReporter, nodeReporter, vitestReporter } from './reporters.ts';

const sharedNode = {
  gitignore: ['node_modules/', 'coverage/', 'dist/'],
  lockfiles: ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'],
  manifest: npmManifest,
  testReporters: [nodeReporter, vitestReporter, jestReporter],
  indexing: {
    scip: 'scip-typescript',
    metadataFiles: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
  },
  toolchain: {
    helperTools: { npm: ['node'], npx: ['node'] },
    interpreters: ['node', 'deno', 'bun'],
    scriptExtensions: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'],
  },
  environment: {
    cacheEnv: { npm_config_cache: 'npm' },
    offlineEnv: { npm_config_offline: 'true' },
    localBinDirs: ['node_modules/.bin'],
    scopeGuardFiles: { 'package.json': '{}' },
    toolReadableRoots: oxlintReadableRoots,
  },
} as const;

export const typescriptPack = definePack({
  id: 'typescript',
  extensions: 'ts tsx mts cts',
  aliases: 'ts tsx',
  ...sharedNode,
  indexing: {
    ...sharedNode.indexing,
    matchesMetadata: fileName => /^(?:tsconfig|jsconfig)(?:\..+)?\.json$/.test(fileName),
  },
  moduleEntryNames: ['index.ts', 'index.tsx'],
  commands: {
    build: 'npm run build',
    lint: `node ${quoteShellArg(oxlintBinPath())} --no-ignore=vcs`,
    test: 'vitest run',
    testRunner: 'vitest',
  },
});

export const javascriptPack = definePack({
  id: 'javascript',
  extensions: 'js jsx mjs cjs',
  aliases: 'js jsx node nodejs',
  ...sharedNode,
  moduleEntryNames: ['index.js', 'index.mjs', 'index.cjs'],
  commands: {
    build: 'node --check src/index.js',
    lint: `node ${quoteShellArg(oxlintBinPath())} --no-ignore=vcs`,
    test: 'node --test',
    testRunner: 'node',
  },
});
