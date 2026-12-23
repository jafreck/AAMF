import '../helpers/memory-workspace-fs.ts';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { expect, it, onTestFinished } from 'vitest';
import { proposal } from '../../src/contracts.ts';
import { schema } from '../../src/configuration.ts';
import {
  builtins, cacheEnvironment, capabilities, checkCapabilities, isBuildArtifact, isSharedPath, isTestPath,
  language, seedCache, sourcePacks,
} from '../../src/languages/index.ts';
import { policy } from '../../src/languages/dependencies.ts';
import { manifests } from '../../src/languages/manifests.ts';
import { applyWiring, scaffold, scaffoldPaths } from '../../src/languages/scaffold.ts';

const plan = proposal.parse({
  architecture: 'library', obligations: [{ id: 'o', description: 'same behavior' }],
  finalization: { tests: ['test'], documentation: ['README'] },
  units: [{ id: 'math', root: '.', contract: 'arithmetic', mode: 'serial', tasks: [
    { id: 'one', description: 'port', paths: ['src/index.js'], sources: ['index.ts'], obligations: ['o'] },
  ] }],
});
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

it.each(ids)('scaffolds and validates %s', async id => {
  const spec = config(id);
  const pack = language(spec, id.toUpperCase());
  const cwd = await lease();
  const paths = scaffoldPaths(spec, plan);
  await scaffold(spec, plan, cwd, signal);
  const bytes = async () => Promise.all(paths.map(file => readFile(join(cwd, file), 'utf8')));
  const first = await bytes();
  expect(first.join('')).not.toContain('{project}');
  expect(first.join('').trim()).not.toEqual('');
  if (pack.manifest) expect((await manifests(pack, cwd, paths)).size).toBeGreaterThan(0);
  await scaffold(spec, plan, cwd, signal);
  expect(await bytes()).toEqual(first);
  const product = paths[0];
  await writeFile(join(cwd, product), first[0] + '\n');
  await scaffold(spec, plan, cwd, signal);
  expect((await bytes())[0]).toBe(first[0] + '\n');
  for (const value of Object.values(cacheEnvironment(pack, cwd))) expect(value.startsWith(`${cwd}/`)).toBe(true);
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
  if (!language(spec, id).scip) expect(() => checkCapabilities(spec)).toThrow(/SCIP/);
  else if (!language(spec, id).commands.testRunner) expect(() => checkCapabilities(spec)).toThrow(/testRunner/);
  else if (!capabilities(language(spec, id)).sourceChecks.length) expect(() => checkCapabilities(spec)).toThrow(/source-checks support/);
  else expect(() => checkCapabilities(spec)).not.toThrow();
});

it('selects mixed source languages in order and admits a synthetic target without stage changes', async () => {
  const spec = config('x', { example: {
    aliases: ['x'], sourceExtension: 'demo', sourceExtensions: ['.dm'], testPatterns: ['**/*.check.dm'],
    scaffoldFiles: { 'app.demo': 'entry {project}' }, gitignore: ['.cache/'],
    defaultCommands: { build: 'demo compile', test: 'demo report', testRunner: 'json' },
    moduleEntryNames: ['app.demo'], unitRootBarrels: ['api.demo'],
    cacheEnv: { DEMO_CACHE: '.cache' }, cacheSeed: ['.cache/vendor'],
  } });
  spec.source.languages = ['ts', 'python', 'typescript', 'js'];
  spec.policy.waivers.push(
    { id: 'stub', scope: 'source-checks-unavailable:stub', approvedBy: 'lead', reason: 'custom language' },
    { id: 'ffi', scope: 'source-checks-unavailable:ffi', approvedBy: 'lead', reason: 'custom language' },
    { id: 'lint', scope: 'source-checks-unavailable:lint-suppression', approvedBy: 'lead', reason: 'custom language' },
  );
  expect(sourcePacks(spec).map(pack => pack.id)).toEqual(['typescript', 'python', 'javascript']);
  checkCapabilities(spec);
  const cwd = await lease();
  const pack = language(spec, 'x');
  await scaffold(spec, plan, cwd, signal);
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
  const spec = config();
  await writeFile(join(cwd, 'package.json'), '{"name":"already"}');
  await symlink(external, join(cwd, 'src'));
  await expect(scaffold(spec, plan, cwd, signal)).rejects.toThrow(/symlink/);
  await expect(applyWiring(cwd, { 'src/x': 'temporary' })).rejects.toThrow(/symlink/);
  await expect(applyWiring(cwd, { '../bad': 'temporary' })).rejects.toThrow();
  await unlink(join(cwd, 'src'));
  await scaffold(spec, plan, cwd, signal);
  expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"already"}');
  await expect(readFile(join(cwd, 'package-lock.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await applyWiring(cwd, { 'src/index.js': 'export * from "./unit.js";' });
  expect(await readFile(join(cwd, 'src/index.js'), 'utf8')).toContain('./unit.js');
  await expect(scaffold(spec, plan, cwd, AbortSignal.abort())).rejects.toThrow();
});

it('generates a locked Cargo workspace and resolves selectors from package manifests', async () => {
  const spec = config('rust');
  const pack = language(spec, 'rust');
  const cwd = await lease();
  const workspace = structuredClone(plan);
  workspace.units.push({ ...workspace.units[0], root: 'crates/util', id: 'util' });
  await scaffold(spec, workspace, cwd, signal);
  const paths = scaffoldPaths(spec, workspace);
  expect(pack.lockedCommand!('cargo +nightly test', paths)).toBe('cargo +nightly test --locked');
  expect(pack.lockedCommand!('cargo test --locked', paths)).toBe('cargo test --locked');
  expect(isSharedPath(pack, '.', 'Cargo.lock')).toBe(true);
  const parsed = await manifests(pack, cwd, paths);
  expect(parsed.get('crates/util/Cargo.toml')?.name).toBe('util');
  expect(parsed.get('Cargo.toml')?.name).toBe('math');
  expect(await readFile(join(cwd, 'Cargo.lock'), 'utf8')).toContain('util');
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

it('scaffolds Rust crate roots with the required unsafe-code forbid', async () => {
  const spec = config('rust');
  const cwd = await lease();
  const workspace = structuredClone(plan);
  workspace.units.push({ ...workspace.units[0], root: 'crates/util', id: 'util' });
  await scaffold(spec, workspace, cwd, signal);
  const roots = scaffoldPaths(spec, workspace).filter(file => file.endsWith('src/lib.rs'));
  expect(roots).toEqual(['crates/util/src/lib.rs', 'src/lib.rs']);
  for (const root of roots) {
    expect(await readFile(join(cwd, root), 'utf8')).toContain('#![forbid(unsafe_code)]');
  }
});

it('scaffolds Rust module trees, internal workspace dependencies, package names, and matching Cargo.lock edges', async () => {
  const spec = config('rust');
  const cwd = await lease();
  const workspace = proposal.parse({
    architecture: 'workspace',
    obligations: [{ id: 'o', description: 'same behavior' }],
    finalization: { tests: ['tests/e2e_test.rs'], documentation: ['README.md'] },
    units: [
      {
        id: 'proto', root: 'crates/celeborn-proto', packageName: 'celeborn-proto', contract: 'proto', mode: 'wide',
        tasks: [
          { id: 'msgs', description: 'messages', paths: ['crates/celeborn-proto/src/common/protocol/ControlMessages.rs'], sources: ['a.ts'], obligations: ['o'] },
          { id: 'kw', description: 'keyword', paths: ['crates/celeborn-proto/src/type/mod.rs', 'crates/celeborn-proto/src/type/Item.rs'], sources: ['b.ts'] },
          { id: 'conflict', description: 'file+dir', paths: ['crates/celeborn-proto/src/common/foo.rs', 'crates/celeborn-proto/src/common/foo/bar.rs'], sources: ['c.ts'] },
        ],
      },
      {
        id: 'config', root: 'crates/celeborn-config', contract: 'config', dependsOn: ['proto'], mode: 'serial',
        tasks: [{ id: 'cfg', description: 'config', paths: ['crates/celeborn-config/src/conf.rs'], sources: ['d.ts'] }],
      },
    ],
  });
  await scaffold(spec, workspace, cwd, signal);
  expect(await readFile(join(cwd, 'crates/celeborn-proto/src/lib.rs'), 'utf8')).toBe(
    '#![forbid(unsafe_code)]\n//! Public library API.\n\npub mod common;\n#[path = "type/mod.rs"]\npub mod r#type;\n',
  );
  expect(await readFile(join(cwd, 'crates/celeborn-proto/src/common/mod.rs'), 'utf8')).toBe(
    'pub mod foo;\npub mod protocol;\n',
  );
  expect(await readFile(join(cwd, 'crates/celeborn-proto/src/common/protocol/mod.rs'), 'utf8')).toBe(
    '#[path = "ControlMessages.rs"]\npub mod control_messages;\n',
  );
  expect(await readFile(join(cwd, 'crates/celeborn-proto/src/common/protocol/ControlMessages.rs'), 'utf8')).toBe('');
  expect(scaffoldPaths(spec, workspace)).not.toContain('crates/celeborn-proto/src/common/foo/mod.rs');
  expect(scaffoldPaths(spec, workspace)).not.toContain('crates/celeborn-proto/src/type/mod.rs');
  const configManifest = parse(await readFile(join(cwd, 'crates/celeborn-config/Cargo.toml'), 'utf8'));
  expect(configManifest).toMatchObject({
    package: { name: 'config', version: '0.1.0', edition: '2021' },
    dependencies: { 'celeborn-proto': { path: '../celeborn-proto' } },
  });
  const lock = parse(await readFile(join(cwd, 'Cargo.lock'), 'utf8'));
  expect(lock).toEqual({
    version: 4,
    package: [
      { name: 'celeborn-proto', version: '0.1.0' },
      { name: 'config', version: '0.1.0', dependencies: ['celeborn-proto'] },
    ],
  });
  expect(await readFile(join(cwd, 'crates/celeborn-config/src/lib.rs'), 'utf8')).toContain('pub mod conf;');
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
  await expect(policy(spec, pack, job, '.', async (names, check) => {
    expect([...names]).toEqual(['ok']);
    check('Danger_Lib');
  })).rejects.toThrow(/Disallowed dependency/);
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
  const job = { root: cwd, cwd, paths: [file], async run(): Promise<never> { throw new Error('unexpected execution'); } };
  await writeFile(join(cwd, file), text);
  await expect(policy(spec, pack, job)).rejects.toThrow(/Disallowed dependency/);
  await writeFile(join(cwd, file), invalid);
  await expect(policy(spec, pack, job)).rejects.toThrow(/Invalid manifest/);
});
