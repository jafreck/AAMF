import { z } from 'zod';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

function parsePackageJson(text: string) {
  const json = attributes.parse(JSON.parse(text));
  const dependencies = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap(key => {
    const versions = z.record(nonEmpty, nonEmpty).parse(json[key] ?? {});
    return Object.entries(versions).map(([dep, version]) => {
      const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version);
      if (alias) return { name: alias[1], alias: dep };
      return { name: dep, local: version.startsWith('file:') ? nonEmpty.parse(version.slice(5)) : undefined };
    });
  });
  return { name: nonEmpty.optional().parse(json.name), dependencies };
}

const nodeShared = {
  ignorePatterns: ['node_modules/', 'coverage/', 'dist/'],
  lockfile: {
    files: ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'],
  },
  dependencies: {
    matches: (file: string) => /(^|\/)package\.json$/.test(file),
    parse: parsePackageJson,
  },
  env: {
    cache: { npm_config_cache: 'npm' },
    offline: { npm_config_offline: 'true' },
    localBinDirs: ['node_modules/.bin'],
  },
} as const;

export const typescriptAdapter = defineAdapter({
  id: 'typescript',
  extensions: 'ts tsx mts cts',
  aliases: 'ts tsx',
  ...nodeShared,
  build: { workspace: 'npm run build' },
  test: { workspace: 'npm test' },
  scip: {
    command: 'scip-typescript',
    metadataFiles: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
    matchesMetadata: fileName => /^(?:tsconfig|jsconfig)(?:\..+)?\.json$/.test(fileName),
  },
});

export const javascriptAdapter = defineAdapter({
  id: 'javascript',
  extensions: 'js jsx mjs cjs',
  aliases: 'js jsx node nodejs',
  ...nodeShared,
  build: { workspace: 'node --check src/index.js' },
  test: { workspace: 'node --test' },
  scip: {
    command: 'scip-typescript',
    metadataFiles: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
    matchesMetadata: fileName => /^(?:tsconfig|jsconfig)(?:\..+)?\.json$/.test(fileName),
  },
});
