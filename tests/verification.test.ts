import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { result, unit, type Dispatch, type Verification } from '../src/contracts.ts';
import { language } from '../src/languages/index.ts';
import { schema, verificationProfile } from '../src/spec.ts';
import { assess, captureBaseline, createVerify, settle, unitAssessment, validateBaseline } from '../src/verification/index.ts';
import { files, snapshot } from '../src/verification/tree.ts';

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
B' && test ! -e dist && mkdir dist && touch dist/cache`;
  for (const scope of ['workspace', 'cold'] as const) {
    const gates = await verify(scope);
    expect(gates).toMatchObject([
      { name: 'manifest-policy', passed: true }, { name: 'source-policy', passed: true },
      { name: `${scope}-build:debug`, passed: true },
      { name: `${scope}-test`, passed: true, diagnostics: 'node: 1 passed, 0 skipped' },
    ]);
  }
  expect(await readdir(env.cwd)).not.toContain('dist');
  expect(await readdir(join(spec.pipeline.stateDir, 'verification'))).toEqual([]);
});

it('rejects a synthetic file pass, malformed evidence and a skipped nonempty suite despite scoped waivers', async () => {
  const { spec, put, verify } = await fixture();
  await put('index.test.js', 'void 0');
  expect((await verify()).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('No tests passed') });
  spec.policy.waivers.push({ id: 'w', scope: 'zero-tests:stage4', approvedBy: 'lead', reason: 'reviewed' });
  expect((await verify()).at(-1)).toMatchObject({ passed: true, waiver: 'w', diagnostics: expect.stringContaining('waived by w') });
  expect((await verify('cold', { stage: 4 })).at(-1)).toMatchObject({ passed: true, waiver: 'w' });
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
  await put('lib/x.js', 'export const answer = 42');
  const member = unit.parse({ id: 'u', root: 'lib', packageName: 'declared', contract: 'api', mode: 'serial',
    publicBoundary: true, tasks: [{ id: 't', paths: ['lib/x.js'], sources: ['input'], description: 'port' }] });
  spec.oracle = {
    captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'exit 3',
    unitCommand: 'test "$AAMF_UNIT_ID" = u', sliceCommands: { u: 'test -f "$AAMF_ORACLE_DIR/data"', other: 'exit 3' },
  };
  const baseline = await captureBaseline(spec, env);
  const gates = await verify('unit', { unit: member, baseline });
  expect(gates.filter(g => g.passed).map(g => g.name)).toEqual([
    'manifest-policy', 'source-policy', 'unit-build', 'unit-boundary', 'unit-test', 'oracle-unit', 'oracle-slice',
  ]);
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
  delete spec.languages.javascript.defaultCommands.unitBoundaryCheck;
  expect((await verify('unit', { unit: member, baseline })).at(-1)).toMatchObject({ name: 'unit-boundary', passed: false });
  await put('lib/package.json', '{}');
  spec.target.commands.unitBuild = 'test {unit} = declared';
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
}, 15_000);

it('rechecks public and external boundaries and scoped lint on workspace and cold heads', async () => {
  const { spec, env, put, verify } = await fixture();
  const member = (id: string, root: string) => unit.parse({
    id, root, mode: 'serial', contract: 'same answer', tasks: [
      { id: `port-${id}`, description: 'port', sources: ['input'], paths: [`${root}/index.js`] },
    ],
  });
  const units = [
    { ...member('core', 'src'), publicBoundary: true, packageName: 'overridden' },
    { ...member('api', 'facade'), externalContract: 'returns 42', packageName: 'external' },
    member('internal', 'private'),
  ];
  await put('src/package.json', '{"type":"module","name":"@org/core"}');
  await put('facade/index.js', 'export const value = 42;');
  await put('private/index.js', 'export const version = 1;');
  spec.target.commands.unitBoundaryCheck = `test "$AAMF_UNIT_ID" != internal && test "{unit}" = "$AAMF_UNIT_PACKAGE" &&
    grep -q 42 "$AAMF_UNIT_PATH/index.js"`;
  spec.target.commands.lint = `test "{unit}" = "$AAMF_UNIT_PACKAGE" &&
    case "$AAMF_UNIT_ID:$AAMF_UNIT_PATH:{unit}" in core:src:@org/core|api:facade:external|internal:private:internal) exit 0;; *) exit 1;; esac`;
  const head = async () => (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const tree = await head();
  const profile = verificationProfile(spec);
  for (const scope of ['workspace', 'cold'] as const) {
    const subject = { scope, units, profile, tree };
    const gates = await verify(scope, subject);
    expect(assess(spec, subject, gates)).toBe('tests-only');
    expect(gates.map(gate => gate.name)).toEqual([
      'manifest-policy', 'source-policy', `${scope}-build`, `${scope}-boundary:core`, `${scope}-boundary:api`,
      `${scope}-test`, `${scope}-lint:core`, `${scope}-lint:api`, `${scope}-lint:internal`,
    ]);
    expect(assess(spec, subject, gates.filter(g => g.name !== `${scope}-boundary:api`))).toBe('blocked');
    expect(assess(spec, subject, gates.map(g => g.name === `${scope}-boundary:api`
      ? { ...gates[3], name: g.name } : g))).toBe('blocked');
    expect(assess(spec, { ...subject, units: units.map(u => ({ ...u, contract: 'new' })) }, gates)).toBe('blocked');
  }
  await put('facade/index.js', 'export const value = -1;');
  const changed = await head();
  expect((await verify('cold', { units, tree: changed, profile })).at(-1))
    .toMatchObject({ name: 'cold-boundary:api', passed: false });
  expect((await verify('workspace')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Scoped lint') });
}, 20_000);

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
  spec.oracle.mutationCommand = 'echo "const =" > src/index.js';
  expect((await verify('cold', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false });
  expect((await verify()).at(-1)).toMatchObject({ name: 'oracle-verify', passed: false });
  spec.oracle.captureCommand = 'true';
  await expect(captureBaseline(spec, env)).rejects.toThrow();
}, 20_000);

it('clones candidates without Git metadata or nested run state and preserves modes', async () => {
  const { spec, env, put, verify } = await fixture();
  await put('.git/HEAD', 'ref: refs/heads/main');
  await put('nested/keep.js', 'export {};');
  await put('nested/bin/run', '#!/bin/sh');
  await chmod(join(env.cwd, 'nested/bin/run'), 0o755);
  spec.pipeline.stateDir = join(env.cwd, 'nested/state');
  await put('nested/state/leak', 'private');
  spec.target.commands.build = 'test ! -e .git && test ! -e nested/state && test -f nested/keep.js && test -x nested/bin/run';
  expect((await verify('scaffold')).at(-1)).toMatchObject({ name: 'scaffold-build', passed: true });
  expect(await readdir(join(env.cwd, 'nested/state/verification'))).toEqual([]);
});

it('rejects edits, timeouts, and cancellation and leaves the candidate intact', async () => {
  const { spec, env, verify, controller } = await fixture();
  for (const command of ['echo overwritten > src/index.js', 'touch src/injected.js', 'chmod +x src/index.js', 'rm src/index.js']) {
    spec.target.commands.build = command;
    expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('modified') });
  }
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.target.commands.build = 'sleep 10';
  spec.verification.commandTimeoutMs = 50;
  expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Timed out') });
  spec.verification.commandTimeoutMs = 3000;
  const pending = verify('scaffold');
  setTimeout(() => controller.abort(new Error('stop')), 80);
  await expect(pending).rejects.toThrow('stop');
});

it('binds exact proof to the tree, profile, baseline, stage, unit and complete suite', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = { captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'grep -q 42 src/index.js' };
  const tree = (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const baseline = await captureBaseline(spec, env);
  const subject = { ...env, scope: 'cold' as const, tree, baseline, stage: 5, profile: verificationProfile(spec) };
  const gates = await verify('cold', subject);
  expect(assess(spec, subject, gates)).toBe('differential');
  expect(assess(spec, { ...subject, stage: 4 }, gates)).toBe('blocked');
  expect(assess(spec, { ...subject, baseline: 'other' }, gates)).toBe('blocked');
  expect(assess(spec, subject, [...gates, gates[0]])).toBe('blocked');
  expect(assess(spec, subject, gates.slice(0, -1))).toBe('blocked');
  for (const mismatch of [{ tree: '0'.repeat(40) }, { profile: 'other' }]) {
    expect(assess(spec, { ...subject, ...mismatch }, gates)).toBe('blocked');
    expect(await verify('cold', mismatch)).toMatchObject([{ name: 'verification', passed: false }]);
  }
  const member = unit.parse({ id: 'u', root: '.', contract: 'api', mode: 'serial',
    tasks: [{ id: 't', paths: ['src/index.js'], sources: ['input'], description: 'port' }] });
  const scoped = { ...subject, scope: 'unit' as const, unit: member, stage: 3 };
  const checks = await verify('unit', scoped);
  expect(unitAssessment(spec, scoped, checks)).toEqual({ status: 'provisional', evidence: 'tests-only' });
  expect(unitAssessment(spec, { ...scoped, unit: { ...member, id: 'other' } }, checks).status).toBe('blocked');
  const debt = [{ id: 'item', shard: 'u', kind: 'provisional' as const }];
  const verdict = { id: 'item', shard: 'u', tree, profile: subject.profile, passed: true };
  expect(settle(spec, subject, gates, debt, [verdict])[0].status).toBe('satisfied');
  expect(settle(spec, subject, checks, debt, [verdict])[0].status).toBe('open');
  expect(settle(spec, subject, gates, debt, [{ ...verdict, tree: 'stale' }])[0].status).toBe('open');
  expect(settle(spec, subject, gates, debt, [])[0].status).toBe('open');
  expect(() => settle(spec, subject, gates, debt, [verdict, verdict])).toThrow('Invalid verdict');
});

it('analyzes actual JS syntax and fails closed on unresolved native delegation', async () => {
  const { spec, put, verify } = await fixture();
  const text = 'export const answer = 42;';
  await put('src/index.js', `${text}\nconst documentation = "// @ts-ignore";`);
  expect((await verify())[1].passed).toBe(true);
  for (const [category, snippet] of [
    ['stub', 'throw new Error("not implemented");'],
    ['ffi', 'import { exec } from "node:child_process";'],
    ['lint-suppression', '// @ts-ignore'],
  ]) {
    await put('src/index.js', `${snippet}\n${text}`);
    expect((await verify()).at(-1)).toMatchObject({
      name: 'source-policy', passed: false, findings: [{ category, paths: ['src/index.js'] }],
    });
  }
  await put('src/index.js', `${text}\nexport function load(name) { return import(name) }`);
  expect((await verify()).at(-1)?.diagnostics).toContain('unavailable');
  spec.policy.waivers.push({ id: 'bridge', scope: 'source-policy-unavailable:ffi', approvedBy: 'lead', reason: 'reviewed' });
  expect((await verify())[1]).toMatchObject({ name: 'source-policy', passed: true, waiver: 'bridge' });
});

it('requires the analyzer to cover every applicable profile, rule and path exactly once', async () => {
  const { spec, verify } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: ['DEBUG'] }, { name: 'prod', defines: [] }];
  const command = (alter = '') => `node -e '
    const {version,requestId,treeOid,profileId,profiles,paths,rules} = JSON.parse(require("fs").readFileSync(0));
    const checks = profiles.flatMap(p => rules.map(rule => ({ profile:p.id,rule,status:"complete",coveredPaths:paths,findings:[] })));
    const response = {version,requestId,treeOid,profileId,analyzer:"fixture/v1",checks};
    ${alter}
    console.log(JSON.stringify(response))'`;
  spec.policy.sourcePolicyCommand = command();
  expect((await verify()).filter(gate => gate.passed).map(gate => gate.name)).toEqual([
    'manifest-policy', 'source-policy', 'workspace-build:debug', 'workspace-build:prod', 'workspace-test',
  ]);
  for (const change of ['checks.pop()', 'checks[0].coveredPaths = []', 'checks.push(checks[0])',
    'response.treeOid = "wrong"', 'response.profileId = "wrong"', 'response.requestId = "wrong"',
    'checks[0].status = "unavailable"; checks[0].reason = "no analyzer"']) {
    spec.policy.sourcePolicyCommand = command(change);
    expect((await verify()).at(-1)).toMatchObject({ name: 'source-policy', passed: false });
  }
});

it('rejects an unrelated, stale, disconnected or prohibited dependency graph before build', async () => {
  const { spec, verify, put } = await fixture();
  await put('package.json', '{"name":"app","dependencies":{"good":"1"}}');
  await put('package-lock.json', '{"lockfileVersion":3}');
  spec.policy.prohibitedDependencies = ['bad'];
  const graph = (alter = '') => `node -e '
    const env = process.env;
    const packages = [
      {id:"a",name:"app",version:"1",manifestPath:"package.json",dependencies:["direct"]},
      {id:"direct",name:"good",version:"1",source:"registry",dependencies:["transitive"]},
      {id:"transitive",name:"fine",version:"1",source:"registry",dependencies:[]}
    ];
    const graph = {schemaVersion:1,complete:true,treeOid:env.AAMF_DEPENDENCY_TREE_OID,
      profileId:env.AAMF_DEPENDENCY_PROFILE_ID,lockDigest:env.AAMF_DEPENDENCY_LOCK_DIGEST,
      manifests:["package.json"],roots:["a"],packages};
    ${alter}
    console.log(JSON.stringify(graph))'`;
  spec.target.commands.dependencyGraph = graph();
  expect((await verify('scaffold')).at(-1)).toMatchObject({ name: 'scaffold-build', passed: true });
  for (const change of ['graph.lockDigest = "wrong"', 'graph.manifests = []', 'packages[1].dependencies = []',
    'packages[2].name = "bad"', 'packages[0].dependencies = ["transitive"]', 'packages.pop()']) {
    spec.target.commands.dependencyGraph = graph(change);
    expect(await verify('scaffold')).toMatchObject([{ name: 'manifest-policy', passed: false }]);
  }
});

it('accepts repair scopes only from validated command envelopes, never file locations or text', async () => {
  const { spec, verify } = await fixture();
  const finding = { id: 'wrong', severity: 'major', category: 'behavior', message: 'see src/other.js', filePath: 'src/other.js' };
  const run = async (findings: unknown[]) => {
    spec.target.commands.build = `echo 'AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}'; exit 7`;
    return (await verify('scaffold')).at(-1);
  };
  const scoped = { ...finding, repairPaths: ['src/index.js'] };
  expect(await run([scoped])).toMatchObject({
    passed: false, exitCode: 7, findings: [{ id: 'wrong', paths: ['src/index.js'], category: 'behavior' }],
  });
  for (const cases of [[finding], [scoped, scoped], [{ ...scoped, repairPaths: ['../escape'] }], [{ ...scoped, severity: '' }]]) {
    expect((await run(cases))?.findings).toBeUndefined();
  }
});

it('distinguishes behavioral mismatch from oracle setup failure and verifier edits', async () => {
  const { spec, env, verify } = await fixture();
  spec.oracle = {
    captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'grep -q 42 src/index.js || exit 2',
    mutationCommand: 'echo broken > src/index.js',
  };
  const baseline = await captureBaseline(spec, env);
  expect(() => validateBaseline('[["sample","YQ=="],["sample","YQ=="]]')).toThrow('Duplicate');
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false, exitCode: 2 });
  spec.oracle.verifyCommand = 'grep -q 42 src/index.js || { echo edited > src/index.js; exit 1; }';
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({
    name: 'oracle-mutation', passed: false, diagnostics: expect.stringContaining('modified'),
  });

  spec.oracle.verifyCommand = `echo 'AAMF_ORACLE_FINDINGS_V1 {"findings":[{"id":"wrong","severity":"major","category":"mismatch","message":"wrong","repairPaths":["src/index.js"]}]}'; exit 1`;
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({
    name: 'oracle-verify', passed: false, exitCode: 1, findings: [{ id: 'wrong', paths: ['src/index.js'] }],
  });
});

it('requires a provisional unit verdict and exact cold oracle proof before recording both settlements', async () => {
  const { database, migrate } = await import('../src/run.ts');
  const { open } = await import('../src/state/schema.ts');
  const { spec, env } = await fixture();
  spec.target.outputPath = join(dirname(env.cwd), 'integrated');
  spec.target.commands.unitBoundaryCheck = 'test "{unit}" != api || grep -q answer "$AAMF_UNIT_PATH/export.js"';
  spec.target.commands.lint = 'test "{unit}" = "$AAMF_UNIT_ID"';
  const sources = ['expected.c', 'api.c'];
  for (const file of sources) await writeFile(join(env.sourceRoot, file), '42');
  const compare = `node --input-type=module -e 'import { answer } from "./api/export.js";
    import { readFileSync } from "node:fs";
    if (answer !== Number(readFileSync(process.env.AAMF_ORACLE_DIR + "/value"))) process.exit(1)'`;
  spec.oracle = {
    captureCommand: 'cp expected.c "$AAMF_ORACLE_DIR/value"', verifyCommand: compare, sliceCommands: { api: compare },
  };
  let omit = true;
  const dispatch: Dispatch = async (a, { cwd }) => {
    const success = { status: 'pass', summary: 'reviewed' };
    if (a.role === 'architect') return result.parse({
      ...success, plan: {
        architecture: 'library', finalization: { tests: ['e2e.test.js'], documentation: ['README.md'] },
        obligations: [{ id: 'value', description: 'same value' }, { id: 'surface', description: 'package' }],
        units: [{ id: 'math', root: 'src', contract: 'answer', mode: 'serial', tasks: [
          { id: 'port', paths: ['src/index.js', 'src/index.test.js'], sources: ['expected.c'],
            description: 'implement', obligations: ['value'] },
        ] }, { id: 'api', root: 'api', publicBoundary: true, contract: 're-export', mode: 'serial', dependsOn: ['math'], tasks: [
          { id: 'expose', paths: ['api/export.js'], sources: ['api.c'], description: 'expose', obligations: ['surface'] },
        ] }],
      },
    });
    if (a.role === 'implementer') {
      if (a.scope.includes('api/export.js')) {
        await mkdir(join(cwd, 'api'), { recursive: true });
        await writeFile(join(cwd, 'api/export.js'), 'export { answer } from "../src/index.js";');
        return result.parse({ ...success, outputFiles: ['api/export.js'] });
      }
      await writeFile(join(cwd, 'src/index.js'), 'export const answer = 42;');
      await writeFile(join(cwd, 'src/index.test.js'), `import { test } from 'node:test';
        import { answer } from './index.js'; test('even', () => { if (answer % 2 !== 0) throw Error(); });`);
      return result.parse({ ...success, outputFiles: ['src/index.js', 'src/index.test.js'] });
    }
    if (a.role !== 'auditor') throw new Error(`Unexpected role: ${a.role}`);
    const witnessed = a.obligations.filter(id => !(omit && a.job === 'verdict' && id === 'value'));
    return result.parse({ ...success, witnessed, checkedFiles: a.scope,
      citations: witnessed.map(id => ({ id, path: a.scope[0], reason: 'Checked against the assigned behavior' })) });
  };
  const adapters = { dispatch, index: async () => ({
    fingerprint: 'source', root: env.sourceRoot, files: sources, overview: 'answer', context: async () => '42',
  }) };
  const signal = AbortSignal.timeout(110_000);
  await expect(migrate(spec, 'run', 'verified', signal, adapters)).rejects.toThrow(/Incomplete verdicts/);
  {
    using db = open(database(spec), true);
    expect(db.prepare("SELECT count(*) n FROM current WHERE name='verified'").get()?.n).toBe(0);
    expect(db.prepare(`SELECT unit,status FROM certificates c JOIN assessments a ON a.verification=c.verification
      ORDER BY unit`).all()).toEqual([{ unit: 'api', status: 'certified' }, { unit: 'math', status: 'provisional' }]);
  }
  omit = false;
  const accepted = await migrate(spec, 'resume', 'verified', signal, adapters);
  using db = open(database(spec), true);
  const settlements = db.prepare(`SELECT s.obligation,s.kind,s.status,s.shard FROM shard_settlements s
    JOIN shard_reviews r ON s.round=r.round AND s.shard=r.shard
    JOIN assignments a ON a.id=r.assignment
    JOIN verifications v ON v.attempt=s.attempt AND v.subject=a.target AND v.actual=a.target
    JOIN gates g ON g.verification=v.id AND g.name='oracle-verify' AND g.passed=1
    JOIN gates b ON b.verification=v.id AND b.name='cold-boundary:api' AND b.passed=1
    JOIN gates l ON l.verification=v.id AND l.name='cold-lint:math' AND l.passed=1
    WHERE s.attempt=? AND v.subject=? AND v.kind='cold' AND v.profile=? ORDER BY s.obligation`)
    .all(accepted.attempt, accepted.tree, verificationProfile(spec));
  expect(settlements).toEqual([
    { obligation: 'contract-api', kind: 'routed', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'surface', kind: 'routed', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'value', kind: 'provisional', status: 'satisfied', shard: 'unit:math' },
  ]);
}, 120_000);
