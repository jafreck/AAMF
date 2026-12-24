import { scriptCommands } from '../helpers/sandbox.ts';
import { fixture } from '../helpers/verification.ts';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

it('blocks prohibited direct, aliased, and locked transitive dependencies before any build', async () => {
  const { spec, put, verify } = await fixture();
  spec.verification.assurance = 'certified';
  spec.policy.prohibitedDependencies = ['bad'];
  const commands = scriptCommands(async () => ({ exitCode: 34 }));
  for (const deps of [{ bad: '1' }, { other: 'npm:bad@1' }, { good: '1' }]) {
    await put('package.json', JSON.stringify({ dependencies: deps }));
    await put('package-lock.json', JSON.stringify({ packages: {
      '': {}, 'node_modules/good': { version: '1' }, 'node_modules/good/node_modules/bad': { version: '1' },
    } }));
    expect(await verify()).toMatchObject([{ name: 'manifest-policy', passed: false, diagnostics: expect.stringContaining('bad') }]);
  }
  spec.target.language = 'rust';
  await put('Cargo.toml', '[package]\nname="main"\n[dev-dependencies]\nfoo = {package="bad", version="1"}');
  expect(await verify()).toMatchObject([{ name: 'manifest-policy', passed: false, diagnostics: expect.stringContaining('bad') }]);
  expect(commands).not.toHaveBeenCalled();
});

it('rejects an unrelated, stale, disconnected or prohibited dependency graph before build', async () => {
  const { spec, verify, put } = await fixture();
  await put('package.json', '{"name":"app","dependencies":{"good":"1"}}');
  await put('package-lock.json', '{"lockfileVersion":3}');
  spec.verification.assurance = 'certified';
  spec.policy.prohibitedDependencies = ['bad'];
  spec.target.commands = { dependencyGraph: 'graph', build: 'build' };
  const graph = (env: Readonly<Record<string, string | undefined>>) => ({
    schemaVersion: 1, complete: true, treeOid: env.AAMF_DEPENDENCY_TREE_OID,
    profileId: env.AAMF_DEPENDENCY_PROFILE_ID, lockDigest: env.AAMF_DEPENDENCY_LOCK_DIGEST,
    manifests: ['package.json'], roots: ['a'], packages: [
      { id: 'a', name: 'app', version: '1', manifestPath: 'package.json', dependencies: ['direct'] },
      { id: 'direct', name: 'good', version: '1', source: 'registry', dependencies: ['transitive'] },
      { id: 'transitive', name: 'fine', version: '1', source: 'registry', dependencies: [] },
    ],
  });
  type Alter = (value: ReturnType<typeof graph>) => void;
  let alter: Alter = () => {};
  let builds = 0;
  scriptCommands(async ({ command, env }) => {
    if (command === 'build') {
      builds++;
      return {};
    }
    expect(command).toBe('graph');
    const response = graph(env!);
    alter(response);
    return { stdout: JSON.stringify(response) };
  });
  expect((await verify('scaffold')).at(-1)).toMatchObject({ name: 'scaffold-build', passed: true });
  const changes: Alter[] = [
    value => { value.lockDigest = 'wrong'; }, value => { value.manifests = []; },
    value => { value.packages[1].dependencies = []; }, value => { value.packages[2].name = 'bad'; },
    value => { value.packages[0].dependencies = ['transitive']; }, value => { value.packages.pop(); },
  ];
  for (alter of changes) {
    expect(await verify('scaffold')).toMatchObject([{ name: 'manifest-policy', passed: false }]);
  }
  expect(builds).toBe(1);
});
