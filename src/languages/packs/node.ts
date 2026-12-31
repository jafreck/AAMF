import { z } from 'zod';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

const workspacesSchema = z.union([
  z.array(nonEmpty),
  z.object({ packages: z.array(nonEmpty).optional() }),
]).optional();

function parsePackageJson(text: string) {
  const json = attributes.parse(JSON.parse(text));
  const dependencies = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap(key => {
    const versions = z.record(nonEmpty, nonEmpty).parse(json[key] ?? {});
    return Object.entries(versions).map(([dep, version]) => {
      const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version);
      if (alias) return { name: alias[1], alias: dep };
      if (version.startsWith('workspace:')) {
        const spec = nonEmpty.parse(version.slice('workspace:'.length));
        if (spec.startsWith('./') || spec.startsWith('../') || spec === '.') {
          return { name: dep, local: spec };
        }
        const wsAlias = /^((?:@[^/]+\/)?[^@*^~]+)@/.exec(spec);
        if (wsAlias) return { name: wsAlias[1], alias: dep, workspace: true };
        return { name: dep, workspace: true };
      }
      const localMatch = /^(?:file|link|portal):(.+)$/.exec(version);
      return { name: dep, local: localMatch ? nonEmpty.parse(localMatch[1]) : undefined };
    });
  });
  const rawWorkspaces = workspacesSchema.parse(json.workspaces);
  const workspaceMembers = Array.isArray(rawWorkspaces) ? rawWorkspaces : rawWorkspaces?.packages;
  return {
    name: nonEmpty.optional().parse(json.name),
    dependencies,
    ...(workspaceMembers?.length ? { workspaceMembers } : {}),
  };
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
    sharedCache: { npm_config_cache: 'npm' },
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
  test: { workspace: 'node --test' },
  scip: {
    command: 'scip-typescript',
    metadataFiles: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
    matchesMetadata: fileName => /^(?:tsconfig|jsconfig)(?:\..+)?\.json$/.test(fileName),
  },
});
