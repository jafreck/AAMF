import { mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../../src/configuration.ts';
import { builtins, cacheEnvironment, capabilities, checkCapabilities, isTestPath, language } from '../../../src/languages/index.ts';

function config(target: string, languages: Record<string, Record<string, unknown>> = {}) {
  return schema.parse({
    projectName: 'Example-Library',
    source: { language: 'ts', path: 'src' },
    target: { language: target, outputPath: 'out' },
    languages,
  });
}

async function lease() {
  const cwd = await mkdtemp(resolve('.conformance-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

it('registers all 21 built-in language packs with unique ids', () => {
  expect(builtins).toHaveLength(21);
  expect(new Set(builtins.map(pack => pack.id)).size).toBe(21);
  expect(capabilities(language(config('rust'), 'rust')).workspaceDependencies).toBe(true);
  expect(capabilities(language(config('typescript'), 'typescript')).workspaceDependencies).toBe(true);
  expect(capabilities(language(config('zig'), 'zig')).workspaceDependencies).toBe(false);
});

it.each(builtins.map(pack => pack.id))('satisfies uniform LanguagePack contract for %s', async id => {
  const spec = config(id);
  const pack = language(spec, id);
  const support = capabilities(pack);
  expect(support).toMatchObject({
    id,
    workspaceDependencies: expect.any(Boolean),
    commands: {
      build: expect.any(Boolean),
      lint: expect.any(Boolean),
      test: expect.any(Boolean),
      format: expect.any(Boolean),
    },
  });
  expect(support).not.toHaveProperty('scaffold');
  expect(support.commands.build).toBe(true);
  expect(support.commands.test).toBe(true);
  expect(pack.extensions.length).toBeGreaterThan(0);
  for (const ext of pack.extensions) expect(ext.startsWith('.')).toBe(true);

  const cwd = await lease();
  for (const value of Object.values(cacheEnvironment(pack, cwd))) {
    expect(value.startsWith(`${cwd}${sep}`)).toBe(true);
  }
  expect(isTestPath(spec, `test/example${pack.extensions[0]}`)).toBe(true);
  expect(isTestPath(spec, `product/contest${pack.extensions[0]}`)).toBe(false);

  if (!pack.indexing.scip) expect(() => checkCapabilities({ ...spec, source: { ...spec.source, language: id, languages: [id] } })).toThrow(/SCIP/);
  else if (!pack.commands.testRunner) expect(() => checkCapabilities(spec)).toThrow(/testRunner/);
  else expect(() => checkCapabilities(spec)).not.toThrow();
});
