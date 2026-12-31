import { z } from 'zod';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

export const phpAdapter = defineAdapter({
  id: 'php',
  extensions: 'php phtml',
  ignorePatterns: ['vendor/'],
  test: { workspace: 'phpunit' },
  lockfile: { files: ['composer.lock'] },
  scip: { command: 'scip-php', metadataFiles: ['composer.json'] },
  dependencies: {
    matches: file => /(^|\/)composer\.json$/.test(file),
    parse(text) {
      const json = attributes.parse(JSON.parse(text));
      const dependencies = ['require', 'require-dev'].flatMap(key =>
        Object.keys(z.record(nonEmpty, nonEmpty).parse(json[key] ?? {}))
          .filter(dep => dep.includes('/'))
          .map(dep => ({ name: dep })),
      );
      return { name: nonEmpty.optional().parse(json.name), dependencies };
    },
  },
  env: {
    cache: { COMPOSER_CACHE_DIR: 'composer' },
    sharedCache: { COMPOSER_CACHE_DIR: 'composer' },
    localBinDirs: ['vendor/bin'],
  },
});
