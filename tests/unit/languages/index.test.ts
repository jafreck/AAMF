import '../../shared/memory-workspace-fs.ts';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../../src/configuration.ts';
import {
  builtins, cacheEnvironment, capabilities, checkCapabilities, isBuildArtifact, isSharedPath, isTestPath,
  language, manifests, policy, seedCache, sourcePacks,
} from '../../../src/languages/index.ts';
import { applyWiring, scaffold, scaffoldPaths } from '../../../src/languages/scaffold.ts';

const signal = new AbortController().signal;
function config(target = 'js', languages = {}) {
  return schema.parse({
    projectName: 'Example-Library', source: { language: 'ts', path: 'src' },
    target: { language: target, outputPath: 'out' }, languages,
  });
}
async function lease() {
  const cwd = await mkdtemp(resolve('.language-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}
const ids = builtins.map(pack => pack.id);

it('does not attach prompt hints to language packs', () => {
  for (const pack of builtins) expect('hints' in pack).toBe(false);
  expect(capabilities(language(config('rust'), 'rust'))).not.toHaveProperty('hints');
});

it('excludes build artifacts through hidden ancestors without matching similarly named sources', () => {
  const pack = language(config('rust'), 'rust');
  expect(isBuildArtifact(pack, 'target/.hidden/new')).toBe(true);
  expect(isBuildArtifact(pack, 'src/.hidden/target/debug')).toBe(true);
  expect(isBuildArtifact(pack, 'src/.hidden/target.rs')).toBe(false);
  expect(isBuildArtifact({ ...pack, gitignore: ['/target/'] }, 'src/target/debug')).toBe(false);
});

it.each(ids)('resolves %s pack metadata and optional deterministic seeds', async id => {
  const spec = config(id);
  const pack = language(spec, id.toUpperCase());
  expect(scaffoldPaths(spec)).toEqual([]);
  const cwd = await lease();
  await scaffold(spec, cwd, signal);
  for (const value of Object.values(cacheEnvironment(pack, cwd))) expect(value.startsWith(`${cwd}${sep}`)).toBe(true);
  expect(isTestPath(spec, `test/example${pack.extensions[0]}`)).toBe(true);
  expect(isTestPath(spec, `product/contest${pack.extensions[0]}`)).toBe(false);
});

it.each(ids)('rejects invalid %s overrides', id => {
  const alias = id === 'go' ? 'js' : 'go';
  expect(() => language(config(id, { [id]: { aliases: [alias] } }), id)).toThrow(/Ambiguous/);
  expect(() => language(config(id, { [id]: { cacheEnv: { PATH: 'tools' } } }), id)).toThrow(/cache variable/);
  const spec = config(id);
  spec.source.language = id;
  spec.source.languages = [];
  if (!language(spec, id).indexing.scip) expect(() => checkCapabilities(spec)).toThrow(/SCIP/);
  else if (!language(spec, id).commands.testRunner) expect(() => checkCapabilities(spec)).toThrow(/testRunner/);
  else expect(() => checkCapabilities(spec)).not.toThrow();
});

it('selects mixed source languages in order and admits a synthetic target without mandatory scaffoldFiles', async () => {
  const unseeded = config('x', { example: {
    aliases: ['x'], sourceExtension: 'demo', sourceExtensions: ['.dm'], testPatterns: ['**/*.check.dm'],
    gitignore: ['.cache/'],
    defaultCommands: { build: 'demo compile', test: 'demo report', testRunner: 'json' },
    moduleEntryNames: ['app.demo'], unitRootBarrels: ['api.demo'],
    cacheEnv: { DEMO_CACHE: '.cache' }, cacheSeed: ['.cache/vendor'],
  } });
  checkCapabilities(unseeded);

  const spec = config('x', { example: {
    aliases: ['x'], sourceExtension: 'demo', sourceExtensions: ['.dm'], testPatterns: ['**/*.check.dm'],
    scaffoldFiles: { 'app.demo': 'entry {project}' }, gitignore: ['.cache/'],
    defaultCommands: { build: 'demo compile', test: 'demo report', testRunner: 'json' },
    moduleEntryNames: ['app.demo'], unitRootBarrels: ['api.demo'],
    cacheEnv: { DEMO_CACHE: '.cache' }, cacheSeed: ['.cache/vendor'],
  } });
  spec.source.languages = ['ts', 'python', 'typescript', 'js'];
  expect(sourcePacks(spec).map(pack => pack.id)).toEqual(['typescript', 'python', 'javascript']);
  checkCapabilities(spec);
  const cwd = await lease();
  const pack = language(spec, 'x');
  await scaffold(spec, cwd, signal);
  expect(await readFile(join(cwd, 'app.demo'), 'utf8')).toBe('entry example_library');
  expect(isSharedPath(pack, '.', 'one/app.demo')).toBe(true);
  expect(isSharedPath(pack, 'one', 'two/app.demo')).toBe(false);
  expect(isSharedPath(pack, 'one', 'one/api.demo')).toBe(true);
  expect(isTestPath(spec, 'pkg/demo.check.dm')).toBe(true);
  expect(isBuildArtifact(pack, '.cache/vendor')).toBe(true);
  const scratch = await lease();
  await mkdir(join(cwd, '.cache'));
  await writeFile(join(cwd, '.cache/vendor'), 'seed');
  await seedCache(pack, cwd, scratch);
  expect(await readFile(join(cacheEnvironment(pack, scratch).DEMO_CACHE, 'vendor'), 'utf8')).toBe('seed');
  await rm(join(cwd, '.cache/vendor'));
  await symlink(join(cwd, 'app.demo'), join(cwd, '.cache/vendor'));
  await expect(seedCache(pack, cwd, scratch)).rejects.toThrow(/symlink/);
  expect(() => language(config('x', { x: {} }), 'x')).toThrow(/sourceExtension/);
});

it('requires an executable unit boundary check for contract-defined compatibility', () => {
  const spec = config('js');
  spec.policy.apiCompatibility = 'contract-defined';
  expect(() => checkCapabilities(spec)).toThrow(/unitBoundaryCheck/);
  spec.target.commands.unitBoundaryCheck = 'check-boundary';
  expect(() => checkCapabilities(spec)).not.toThrow();
});

it('rejects indexer overrides for unselected source languages', () => {
  const spec = schema.parse({
    projectName: 'indexed',
    source: { path: 'source', language: 'typescript', indexers: { python: { command: 'scip-python' } } },
    target: { outputPath: 'target', language: 'javascript' },
  });
  expect(() => checkCapabilities(spec)).toThrow(/Unknown SCIP indexer language: python/);
});

it('guards scaffold and temporary wiring paths and leaves existing manifests unmodified', async () => {
  const cwd = await lease();
  const external = await lease();
  const spec = config('javascript', {
    javascript: {
      scaffoldFiles: {
        'package.json': '{"name":"{project}","private":true,"type":"module"}\n',
        'src/index.js': 'export {};\n',
      },
    },
  });
  await writeFile(join(cwd, 'package.json'), '{"name":"already"}');
  await symlink(external, join(cwd, 'src'));
  await expect(scaffold(spec, cwd, signal)).rejects.toThrow(/symlink/);
  await expect(applyWiring(cwd, { 'src/x': 'temporary' })).rejects.toThrow(/symlink/);
  await expect(applyWiring(cwd, { '../bad': 'temporary' })).rejects.toThrow();
  await unlink(join(cwd, 'src'));
  await scaffold(spec, cwd, signal);
  expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"already"}');
  await applyWiring(cwd, { 'src/index.js': 'export * from "./unit.js";' });
  expect(await readFile(join(cwd, 'src/index.js'), 'utf8')).toContain('./unit.js');
  await expect(scaffold(spec, cwd, AbortSignal.abort())).rejects.toThrow();
});

it('validates Cargo workspace manifests and resolves selectors from package manifests', async () => {
  const spec = config('rust');
  const pack = language(spec, 'rust');
  const cwd = await lease();
  await mkdir(join(cwd, 'crates/util/src'), { recursive: true });
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["crates/util"]\n[package]\nname = "math"\nversion = "0.1.0"\nedition = "2024"\n');
  await writeFile(join(cwd, 'crates/util/Cargo.toml'), '[package]\nname = "util"\nversion = "0.1.0"\nedition = "2024"\n');
  await writeFile(join(cwd, 'Cargo.lock'), 'version = 4\n[[package]]\nname = "math"\nversion = "0.1.0"\n[[package]]\nname = "util"\nversion = "0.1.0"\n');
  const paths = ['Cargo.toml', 'Cargo.lock', 'crates/util/Cargo.toml'];
  expect(pack.environment.lockCommand!('cargo +nightly test', paths)).toBe('cargo +nightly test --locked');
  expect(pack.environment.lockCommand!('cargo test --locked', paths)).toBe('cargo test --locked');
  expect(isSharedPath(pack, '.', 'Cargo.lock')).toBe(true);
  const parsed = await manifests(pack, cwd, paths);
  expect(parsed.get('crates/util/Cargo.toml')?.name).toBe('util');
  expect(parsed.get('Cargo.toml')?.name).toBe('math');
  spec.policy.allowExternalDependencies = false;
  const metadata = [...parsed].map(([file, manifest]) => ({
    name: manifest.name, version: '0.1.0', source: null, manifest_path: join(cwd, file),
  }));
  const job = { root: cwd, cwd, paths, async run(command: string) {
    expect(command).toContain('metadata --locked --offline');
    return { stdout: JSON.stringify({ packages: metadata }), exitCode: 0 };
  } };
  expect((await policy(spec, pack, job, 'crates/util')).packageName).toBe('util');
  metadata.pop();
  await expect(policy(spec, pack, job)).rejects.toThrow(/Unresolved Cargo package/);
});

it('requires npm lock edges at a resolvable location and checks the original manifest specifier', async () => {
  const spec = config();
  spec.policy.prohibitedDependencies = ['forbidden'];
  const pack = language(spec, 'js');
  const cwd = await lease();
  const paths = ['package.json', 'package-lock.json'];
  const job = { root: cwd, cwd, paths, async run(): Promise<never> { throw new Error('unexpected execution'); } };
  const root = { name: 'demo', dependencies: { math: '^1' } };
  await writeFile(join(cwd, 'package.json'), JSON.stringify(root));
  const lock = (location: string) => writeFile(join(cwd, 'package-lock.json'), JSON.stringify({
    packages: { '': root, 'node_modules/math': { version: '1.0.0', dependencies: { op: '2' } }, [location]: { version: '2.0.0' } },
  }));
  await lock('node_modules/math/node_modules/op');
  expect((await policy(spec, pack, job, '.')).packageName).toEqual('demo');
  await lock('node_modules/other/node_modules/op');
  await expect(policy(spec, pack, job)).rejects.toThrow(/Missing locked dependency/);
  root.dependencies.math = '^2';
  await lock('node_modules/op');
  await expect(policy(spec, pack, job)).rejects.toThrow(/Stale package-lock/);
});

it('applies a resolved-dependency waiver only in the absence of evidence, never to prohibited names', async () => {
  const spec = config('python');
  const cwd = await lease();
  const pack = language(spec, 'python');
  const job = { root: cwd, cwd, paths: ['requirements.txt'], async run(): Promise<never> { throw new Error('unexpected execution'); } };
  spec.policy.prohibitedDependencies.push('danger-lib');
  spec.policy.waivers.push({ id: 'reviewed', scope: 'resolved-dependencies', reason: 'manual review', approvedBy: 'ops' });
  await writeFile(join(cwd, 'requirements.txt'), 'ok==1\n');
  expect((await policy(spec, pack, job)).waiver).toBe('reviewed');
  await writeFile(join(cwd, 'requirements.txt'), 'Danger_Lib==1\n');
  await expect(policy(spec, pack, job)).rejects.toThrow(/Disallowed dependency/);
});

it.each([
  ['js', 'package.json', '{"dependencies":{"ok":"npm:bad@1"}}', '{"name":1}'],
  ['go', 'go.mod', 'module test\nrequire bad v1.0.0', 'module test\nrequire (\n'],
  ['python', 'pyproject.toml', '[project]\ndependencies = ["bad>=1"]', 'invalid'],
  ['rust', 'Cargo.toml', '[package]\nname="lib"\n[dependencies]\nok={package="bad"}', '[bad]'],
  ['csharp', 'Lib.csproj', '<Project><ItemGroup><PackageReference Include="bad"/></ItemGroup></Project>', '<unrelated/>'],
  ['java', 'pom.xml', '<project><dependency><artifactId>bad</artifactId></dependency></project>', '<bad/>'],
  ['php', 'composer.json', '{"require-dev":{"org/bad":"^1"}}', '{"require":42}'],
])('rejects prohibited declarations and malformed %s manifests', async (id, file, text, invalid) => {
  const cwd = await lease();
  const spec = config(id);
  spec.policy.prohibitedDependencies.push('bad', 'org/bad');
  const pack = language(spec, id);
  const job = { root: cwd, cwd, paths: [file], async run(command: string) {
    if (command.startsWith('go mod edit -json')) {
      if (text.includes('bad') && file === 'go.mod' && await readFile(join(cwd, file), 'utf8') === text) {
        return { stdout: JSON.stringify({ Module: { Path: 'test' }, Require: [{ Path: 'bad', Version: 'v1.0.0' }] }), exitCode: 0 };
      }
      throw new Error('go mod edit failed');
    }
    throw new Error('unexpected execution');
  } };
  await writeFile(join(cwd, file), text);
  await expect(policy(spec, pack, job)).rejects.toThrow(/Disallowed dependency/);
  await writeFile(join(cwd, file), invalid);
  await expect(policy(spec, pack, job)).rejects.toThrow(/Invalid manifest/);
});
