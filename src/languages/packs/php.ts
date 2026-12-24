import { z } from 'zod';
import type { ManifestAdapter } from '../contract.ts';
import { attributes, definePack, envReference, junitReporter, nonEmpty } from './shared.ts';

export const composerManifest: ManifestAdapter = {
  id: 'composer',
  matches: file => /(^|\/)composer\.json$/.test(file),
  parse(text) {
    const json = attributes.parse(JSON.parse(text));
    const dependencies = ['require', 'require-dev'].flatMap(key =>
      Object.keys(z.record(nonEmpty, nonEmpty).parse(json[key] ?? {})).filter(dep => dep.includes('/')).map(dep => ({ name: dep })));
    return { name: nonEmpty.optional().parse(json.name), dependencies };
  },
};

export const phpPack = definePack({
  id: 'php',
  extensions: 'php phtml',
  lockfiles: ['composer.lock'],
  gitignore: ['vendor/'],
  testFilename: /Test\.php$/,
  manifest: composerManifest,
  testReporters: [junitReporter],
  toolchain: { interpreters: ['php'], scriptExtensions: ['.php'] },
  indexing: { scip: 'scip-php', metadataFiles: ['composer.json'] },
  environment: { cacheEnv: { COMPOSER_CACHE_DIR: 'composer' } },
  commands: {
    build: 'php -l src/Library.php',
    test: `phpunit --log-junit "${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`,
    testRunner: 'junit',
  },
  scaffoldFiles: {
    'composer.json': '{"name":"migration/{project}","autoload":{"psr-4":{"Library\\\\":"src/"}}}\n',
    'src/Library.php': '<?php\ndeclare(strict_types=1);\n',
  },
});
