import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { unit, type Verification } from '../src/contracts.ts';
import { language } from '../src/languages/index.ts';
import { schema } from '../src/spec.ts';
import { captureBaseline, createVerify } from '../src/verification/index.ts';

async function fixture() {
  const dir = await mkdtemp(resolve('.verify-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'target');
  const sourceRoot = join(dir, 'source');
  await mkdir(sourceRoot);
  await writeFile(join(sourceRoot, 'input'), Buffer.from([0, 255, 1]));
  async function put(path: string, text: string) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  await put('src/index.js', 'export const answer = 42;');
  await put('index.test.js', `import { test } from 'node:test';
    import { strictEqual } from 'node:assert';
    import { answer } from './src/index.js';
    test('the answer', () => strictEqual(answer, 42));`);
  const spec = schema.parse({
    projectName: 'verify',
    source: { path: sourceRoot, language: 'c' },
    target: { outputPath: cwd, language: 'js' },
    pipeline: { stateDir: join(dir, 'state'), confinement: { enabled: process.platform === 'darwin' } },
  });
  const controller = new AbortController();
  const env = { cwd, sourceRoot, signal: controller.signal };
  const verify = (scope: Verification['scope'] = 'workspace', options?: Partial<Verification>) =>
    createVerify(spec)({ ...env, scope, ...options });
  return { spec, put, verify, env, controller };
}

it('runs real Node evidence, profiles and cold verification on disposable candidates', async () => {
  const { spec, env, verify } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: ['A', 'B'] }];
  spec.target.commands.build = `test "$AAMF_BUILD_PROFILE" = debug && test "$AAMF_BUILD_PROFILE_DEFINES" = 'A
B' && test ! -e cache && touch cache`;
  for (const scope of ['workspace', 'cold'] as const) {
    const gates = await verify(scope);
    expect(gates).toMatchObject([
      { name: 'manifest-policy', passed: true }, { name: `${scope}-build:debug`, passed: true },
      { name: `${scope}-test`, passed: true, diagnostics: 'node: 1 passed, 0 skipped' },
    ]);
  }
  expect(await readdir(env.cwd)).not.toContain('cache');
  expect(await readdir(join(spec.pipeline.stateDir, 'verification'))).toEqual([]);
});

it('rejects a synthetic file pass, malformed evidence and a skipped nonempty suite despite scoped waivers', async () => {
  const { spec, put, verify } = await fixture();
  await put('index.test.js', 'void 0');
  expect((await verify()).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('No tests passed') });
  spec.policy.waivers.push({ id: 'w', scope: 'zero-tests:stage4', approvedBy: 'lead', reason: 'reviewed' });
  expect((await verify()).at(-1)?.diagnostics).toContain('waived by w');
  expect((await verify('cold')).at(-1)?.passed).toBe(false);
  await put('index.test.js', `import { test } from 'node:test'; test.skip('not run', () => {});`);
  expect((await verify()).at(-1)?.passed).toBe(false);
  spec.target.commands.test = 'echo "1 passed"';
  expect((await verify()).at(-1)?.passed).toBe(false);
});

it('uses custom packs, manifest package selectors, explicit unit boundaries and unit oracle slices', async () => {
  const { spec, put, verify, env } = await fixture();
  spec.languages.javascript = {
    aliases: ['es'], sourceExtension: 'js', sourceExtensions: ['.mjs'], promptHints: ['ESM'], defaultCommands: {
      unitBuild: 'test {unit} = @org/mod', unitBoundaryCheck: 'test "$AAMF_UNIT_PATH" = lib',
      unitTestRunner: 'json', unitTest: `echo '{"total":1,"passed":1,"failed":0,"skipped":0}'`,
    },
  };
  spec.target.language = 'ES';
  expect(language(spec, 'es')).toMatchObject({ hints: ['ESM'], extensions: ['.js', '.mjs'] });
  await put('lib/package.json', '{"name":"@org/mod"}');
  const member = unit.parse({ id: 'u', root: 'lib', contract: 'api', mode: 'serial',
    tasks: [{ id: 't', paths: ['lib/x'], sources: ['input'], description: 'port' }] });
  spec.oracle = {
    captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'exit 3',
    unitCommand: 'test "$AAMF_UNIT_ID" = u', sliceCommands: { u: 'test -f "$AAMF_ORACLE_DIR/data"', other: 'exit 3' },
  };
  const baseline = await captureBaseline(spec, env);
  const gates = await verify('unit', { unit: member, baseline });
  expect(gates.filter(g => g.passed).map(g => g.name)).toEqual([
    'manifest-policy', 'unit-build', 'unit-boundary', 'unit-test', 'oracle-unit', 'oracle-slice',
  ]);
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
});

it('blocks prohibited direct, aliased, and locked transitive dependencies before any build', async () => {
  const { spec, put, verify } = await fixture();
  spec.policy.prohibitedDependencies = ['bad'];
  spec.target.commands.build = 'exit 34';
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
});

it.each([
  ['cargo', [
    { type: 'suite', event: 'started', test_count: 1 }, { type: 'test', event: 'started', name: 'a' },
    { type: 'test', event: 'ok', name: 'a' }, { type: 'suite', event: 'ok', passed: 1, failed: 0, ignored: 0 },
  ]],
  ['go', [
    { Package: 'p', Action: 'start' }, { Package: 'p', Test: 'a', Action: 'run' },
    { Package: 'p', Test: 'a', Action: 'pass' }, { Package: 'p', Action: 'pass' },
  ]],
] as const)('requires completed %s suites, not just positive events', async (runner, events) => {
  const { spec, verify } = await fixture();
  spec.target.commands = { build: 'true', testRunner: runner };
  const output = events.map(event => JSON.stringify(event));
  for (const passed of [true, false]) {
    spec.target.commands.test = `echo '${output.join('\n')}'`;
    expect((await verify()).at(-1)).toMatchObject({ name: 'workspace-test', passed });
    output.pop();
  }
});

it('parses fresh XML and Vitest files and rejects summary and case disagreements', async () => {
  const { spec, verify } = await fixture();
  spec.target.commands = { build: 'true', testRunner: 'pytest' };
  for (const passed of [true, false]) {
    spec.target.commands.test = `echo '<testsuite tests="${passed ? 1 : 2}"><testcase name="one"/></testsuite>' > "$AAMF_TEST_REPORT_DIR/test.xml"`;
    expect((await verify()).at(-1)?.passed).toBe(passed);
  }
  spec.target.commands.testRunner = 'vitest';
  for (const passed of [true, false]) {
    const report = {
      success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numFailedTestSuites: 0, numPendingTests: 0,
      testResults: [{ assertionResults: [{ status: passed ? 'passed' : 'failed' }] }],
    };
    spec.target.commands.test = `echo '${JSON.stringify(report)}' > "$AAMF_TEST_REPORT_DIR/test.json"`;
    expect((await verify()).at(-1)?.passed).toBe(passed);
  }
});

it('round-trips binary baselines, checks both mutation controls, and rejects accidental oracle success', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    captureCommand: 'mkdir "$AAMF_ORACLE_DIR/nested" && cp input "$AAMF_ORACLE_DIR/nested/data"',
    verifyCommand: 'cmp "$AAMF_SOURCE_PATH/input" "$AAMF_ORACLE_DIR/nested/data" && grep -q 42 src/index.js',
    differentialCommand: 'test "$AAMF_TARGET_PATH" = "$PWD"', policyCommand: 'test -f src/index.js',
    mutationCommand: 'echo broken > src/index.js',
  };
  const baseline = await captureBaseline(spec, env);
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: true });
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.oracle.mutationCommand = 'echo 42 > src/index.js';
  expect((await verify('cold', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false });
  expect((await verify()).at(-1)).toMatchObject({ name: 'oracle-verify', passed: false });
  spec.oracle.captureCommand = 'true';
  await expect(captureBaseline(spec, env)).rejects.toThrow();
});

it('rejects edits, timeouts, and cancellation and leaves the candidate intact', async () => {
  const { spec, env, verify, controller } = await fixture();
  spec.target.commands.build = 'echo overwritten > src/index.js';
  expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('modified') });
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.target.commands.build = 'sleep 10';
  spec.verification.commandTimeoutMs = 50;
  expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Timed out') });
  spec.verification.commandTimeoutMs = 3000;
  const pending = verify('scaffold');
  setTimeout(() => controller.abort(new Error('stop')), 80);
  await expect(pending).rejects.toThrow('stop');
});
