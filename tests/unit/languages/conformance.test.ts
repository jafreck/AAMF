import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { schema } from '../../../src/configuration.ts';
import { builtins, cacheEnvironment, capabilities, checkCapabilities, isTestPath, language, manifests } from '../../../src/languages/index.ts';
import { scaffold, scaffoldPaths } from '../../../src/languages/scaffold.ts';

const plan = proposal.parse({
  architecture: 'library',
  obligations: [{ id: 'o', description: 'same behavior' }],
  finalization: { tests: ['test'], documentation: ['README'] },
  units: [{
    id: 'math',
    root: '.',
    contract: 'arithmetic',
    mode: 'serial',
    tasks: [{ id: 'one', description: 'port', paths: ['src/index.js'], sources: ['index.ts'], obligations: ['o'] }],
  }],
});

const signal = new AbortController().signal;

function config(target: string) {
  return schema.parse({
    projectName: 'Example-Library',
    source: { language: 'ts', path: 'src' },
    target: { language: target, outputPath: 'out' },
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
});

it.each(builtins.map(pack => pack.id))('satisfies uniform LanguagePack contract for %s', async id => {
  const spec = config(id);
  const pack = language(spec, id);
  const support = capabilities(pack);
  expect(support).toMatchObject({
    id,
    scaffold: true,
    commands: {
      build: expect.any(Boolean),
      lint: expect.any(Boolean),
      test: expect.any(Boolean),
      format: expect.any(Boolean),
    },
  });
  expect(support.commands.build).toBe(true);
  expect(support.commands.test).toBe(true);
  expect(pack.extensions.length).toBeGreaterThan(0);
  for (const ext of pack.extensions) expect(ext.startsWith('.')).toBe(true);

  const cwd = await lease();
  const paths = scaffoldPaths(spec, plan);
  await scaffold(spec, plan, cwd, signal);
  const readAll = () => Promise.all(paths.map(file => readFile(join(cwd, file), 'utf8')));
  const first = await readAll();
  expect(first.join('')).not.toContain('{project}');
  expect(first.join('').trim()).not.toEqual('');
  if (pack.manifest) expect((await manifests(pack, cwd, paths)).size).toBeGreaterThan(0);

  await scaffold(spec, plan, cwd, signal);
  expect(await readAll()).toEqual(first);

  await writeFile(join(cwd, paths[0]), `${first[0]}\n`);
  await scaffold(spec, plan, cwd, signal);
  expect((await readAll())[0]).toBe(`${first[0]}\n`);

  for (const value of Object.values(cacheEnvironment(pack, cwd))) {
    expect(value.startsWith(`${cwd}${sep}`)).toBe(true);
  }
  expect(isTestPath(spec, `test/example${pack.extensions[0]}`)).toBe(true);
  expect(isTestPath(spec, `product/contest${pack.extensions[0]}`)).toBe(false);

  if (!pack.indexing.scip) expect(() => checkCapabilities({ ...spec, source: { ...spec.source, language: id, languages: [id] } })).toThrow(/SCIP/);
  else if (!pack.commands.testRunner) expect(() => checkCapabilities(spec)).toThrow(/testRunner/);
  else if (!support.sourceChecks.length) expect(() => checkCapabilities(spec)).toThrow(/source-checks support/);
  else expect(() => checkCapabilities(spec)).not.toThrow();
});
