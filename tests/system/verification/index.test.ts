import { SandboxService, type SandboxExecRequest } from '@cadre-dev/framework/runtime';
import { fixture } from '../../shared/verification.ts';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

function scriptCommands(run: (request: SandboxExecRequest) => Promise<{ stdout?: string; stderr?: string; exitCode?: number }>) {
  return vi.spyOn(SandboxService.prototype, 'exec').mockImplementation(async request => ({
    durationMs: 0, timedOut: false, exitCode: 0, stdout: '', stderr: '', ...await run(request),
  }));
}
import { unit, type Gate, type Verification } from '../../../src/contracts.ts';
import { language } from '../../../src/languages/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { schema, verificationProfile, type Spec } from '../../../src/spec.ts';
import { assess, captureBaseline, createFormat, createVerify, requiredGates, settle, unitAssessment } from '../../../src/verification/index.ts';
import { files, snapshot } from '../../../src/verification/tree.ts';
import { gates as scopeGates } from '../../behavior-corpus.ts';

const assurance = {
  scaffold: 'build-only', task: 'manifest-only', unit: 'tests-only', workspace: 'differential', cold: 'differential',
};

const isOxlintCheck = (command: string, args?: readonly string[]) => {
  const full = args?.length ? [command, ...args].join(' ') : command;
  return full.includes('oxlint') && full.includes('--format json');
};

const node = (code: string) => `node -e "${code}"`;

it('runs real Node evidence, profiles and cold verification on disposable candidates', async () => {
  const { spec, env, verify } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: ['A', 'B'] }];
  spec.target.commands.build = node(
    "const fs=require('fs');if(process.env.AAMF_BUILD_PROFILE!=='debug'||process.env.AAMF_BUILD_PROFILE_DEFINES!=='A\\nB'||fs.existsSync('dist'))process.exit(1);fs.mkdirSync('dist');fs.writeFileSync('dist/cache','');",
  );
  for (const scope of ['workspace', 'cold'] as const) {
    const gates = await verify(scope);
    expect(gates).toMatchObject([
      { name: 'manifest-policy', passed: true },
      { name: `${scope}-build:debug`, passed: true },
      { name: `${scope}-test`, passed: true, diagnostics: 'node: 1 passed, 0 skipped' },
      { name: `${scope}-lint`, passed: true },
    ]);
  }
  expect(await readdir(env.cwd)).not.toContain('dist');
  expect(await readdir(join(spec.pipeline.stateDir, 'verification'))).toEqual([]);
});

it('binds test identities only to complete failing reports, not malformed reports or setup errors', async () => {
  const { spec, verify, put } = await fixture();
  await put('index.test.js', 'throw Error("setup failed");');
  const setup = (await verify()).at(-1);
  expect(setup?.passed).toBe(false);
  expect(setup?.attribution).toMatchObject({ kind: 'unattributable', reason: 'non-assertion' });
  const failedTests = [{ path: 'index.test.js', name: 'preserves fractions' }];
  await put('index.test.js', `import { describe, it } from 'node:test'; import { strictEqual } from 'node:assert';
    describe('arithmetic', () => it('preserves fractions', () => strictEqual(0, 0.5)));`);
  const attribution = { kind: 'attributed', tests: failedTests };
  expect((await verify()).at(-1)).toMatchObject({ passed: false, exitCode: 1, attribution });
  spec.target.commands.testRunner = 'json';
  const run = async (failed: number) => {
    const report = { total: 1, passed: 0, skipped: 0, failed, failedTests };
    const encoded = Buffer.from(JSON.stringify(report)).toString('base64');
    spec.target.commands.test = node(
      `process.stdout.write(Buffer.from('${encoded}','base64'));process.exit(101);`,
    );
    return (await verify()).at(-1);
  };
  expect(await run(1)).toMatchObject({ passed: false, exitCode: 101, attribution });
  const invalid = await run(2);
  expect(invalid?.passed).toBe(false);
  expect(invalid?.attribution).toMatchObject({ kind: 'unattributable', reason: 'invalid-report' });
});

it('requires the protected assertion itself to pass, not just an unrelated test', async () => {
  const { verify, put, spec } = await fixture();
  const requiredTests = [{ path: 'index.test.js', name: 'fractions' }];
  const check = async (skip: boolean) => {
    await put('index.test.js', `import { test } from 'node:test';
      test('unrelated', () => {}); test('fractions', { skip: ${skip} }, () => {});`);
    return (await verify('cold', { requiredTests })).at(-1);
  };
  expect(await check(true)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('fractions') });
  expect(await check(false)).toMatchObject({ passed: true });
  spec.target.commands.testRunner = 'json';
  const counts = { total: 1, passed: 1, skipped: 0, failed: 0 };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
  spec.target.commands.test = node(`process.stdout.write(Buffer.from('${encode(counts)}','base64'));`);
  expect((await verify('workspace', { requiredTests })).at(-1)?.passed).toBe(false);
  spec.target.commands.test = node(
    `process.stdout.write(Buffer.from('${encode({ ...counts, passedTests: requiredTests })}','base64'));`,
  );
  expect((await verify('workspace', { requiredTests })).at(-1)?.passed).toBe(true);
});

it('uses custom packs, manifest package selectors and explicit unit boundaries', async () => {
  const { spec, put, verify } = await fixture();
  const passReport = Buffer.from('{"total":1,"passed":1,"failed":0,"skipped":0}').toString('base64');
  spec.languages.javascript = {
    aliases: ['es'], sourceExtension: 'js', sourceExtensions: ['.mjs'], defaultCommands: {
      unitBuild: node("if('{unit}'!=='@org/mod')process.exit(1);"),
      unitBoundaryCheck: node("if(process.env.AAMF_UNIT_PATH!=='lib')process.exit(1);"),
      unitTestRunner: 'json',
      unitTest: node(`process.stdout.write(Buffer.from('${passReport}','base64'));`),
    },
  };
  spec.target.language = 'ES';
  expect(language(spec, 'es')).toMatchObject({ extensions: ['.js', '.mjs'] });
  await put('lib/package.json', '{"name":"@org/mod"}');
  await put('lib/x.js', 'export const answer = 42');
  const member = unit.parse({ id: 'u', root: 'lib', packageName: 'declared', contract: 'api',
    publicBoundary: true, tasks: [{ id: 't', paths: ['lib/x.js'], sources: ['input'], description: 'port' }] });
  spec.oracle = {
    captureCommand: node("const fs=require('fs'),p=require('path');fs.copyFileSync('input',p.join(process.env.AAMF_ORACLE_DIR,'data'));"),
    verifyCommand: node('process.exit(3);'),
  };
  const gates = await verify('unit', { unit: member });
  expect(gates.filter(g => g.passed).map(g => g.name)).toEqual([
    'manifest-policy', 'unit-build', 'unit-boundary', 'unit-test',
  ]);
  expect((await verify('task', { unit: member })).map(g => g.name)).toEqual(['manifest-policy']);
  delete spec.languages.javascript.defaultCommands.unitBoundaryCheck;
  expect((await verify('unit', { unit: member })).at(-1)).toMatchObject({ name: 'unit-boundary', passed: false });
  await put('lib/package.json', '{}');
  spec.target.commands.unitBuild = node("if('{unit}'!=='declared')process.exit(1);");
  expect((await verify('task', { unit: member })).map(g => g.name)).toEqual(['manifest-policy']);
});

it('rechecks public and external boundaries and scoped lint on workspace and cold heads', async () => {
  const { spec, env, put, verify } = await fixture();
  const member = (id: string, root: string) => unit.parse({
    id, root, contract: 'same answer', tasks: [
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
  spec.target.commands.unitBoundaryCheck = node(
    "const fs=require('fs'),p=require('path');if(process.env.AAMF_UNIT_ID==='internal'||'{unit}'!==process.env.AAMF_UNIT_PACKAGE||!fs.readFileSync(p.join(process.env.AAMF_UNIT_PATH,'index.js'),'utf8').includes('42'))process.exit(1);",
  );
  spec.target.commands.lint = node(
    "const key=process.env.AAMF_UNIT_ID+':'+process.env.AAMF_UNIT_PATH+':{unit}';if('{unit}'!==process.env.AAMF_UNIT_PACKAGE||!['core:src:@org/core','api:facade:external','internal:private:internal'].includes(key))process.exit(1);",
  );
  const head = async () => (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const tree = await head();
  const profile = verificationProfile(spec);
  for (const scope of ['workspace', 'cold'] as const) {
    const subject = { scope, units, profile, tree };
    const gates = await verify(scope, subject);
    expect(assess(spec, subject, gates)).toBe('tests-only');
    expect(gates.map(gate => gate.name)).toEqual([
      'manifest-policy', `${scope}-build`, `${scope}-boundary:core`, `${scope}-boundary:api`,
      `${scope}-test`, `${scope}-lint:core`, `${scope}-lint:api`, `${scope}-lint:internal`,
    ]);
    expect(assess(spec, subject, gates.filter(g => g.name !== `${scope}-boundary:api`))).toBe('blocked');
    expect(assess(spec, subject, gates.map(g => g.name === `${scope}-boundary:api`
      ? { ...gates[2], name: g.name } : g))).toBe('blocked');
    expect(assess(spec, { ...subject, units: units.map(u => ({ ...u, contract: 'new' })) }, gates)).toBe('blocked');
  }
  await put('facade/index.js', 'export const value = -1;');
  const changed = await head();
  expect((await verify('cold', { units, tree: changed, profile })).at(-1))
    .toMatchObject({ name: 'cold-boundary:api', passed: false });
  expect((await verify('workspace')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Scoped lint') });
});

it('binds exact proof to the tree, profile, baseline, stage, unit and complete suite', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    captureCommand: node("const fs=require('fs'),p=require('path');fs.copyFileSync('input',p.join(process.env.AAMF_ORACLE_DIR,'data'));"),
    verifyCommand: node("if(!require('fs').readFileSync('src/index.js','utf8').includes('42'))process.exit(1);"),
  };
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
  const member = unit.parse({ id: 'u', root: '.', contract: 'api',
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

it('distinguishes missing, conflicting and incomplete identities from attributable test failures', async () => {
  const { spec, verify, env, put } = await fixture();
  spec.target.commands = { build: 'build', test: 'tests', testRunner: 'json' };
  const test = { path: 'index.test.js', name: 'the answer' };
  const report = { total: 2, passed: 1, failed: 1, skipped: 0 };
  let stdout = JSON.stringify(report);
  let stderr = '';
  const commands = scriptCommands(async ({ command, args }) => {
    if (isOxlintCheck(command, args)) return { stdout: '{"diagnostics":[]}' };
    return command === 'tests' ? { stdout, stderr, exitCode: 101 } : {};
  });
  try {
    const failure = async () => (await verify()).at(-1)?.attribution;
    expect(await failure()).toEqual({ kind: 'unattributable', reason: 'no-identities' });
    stdout = JSON.stringify({ ...report, failedTests: [test], passedTests: [test] });
    expect(await failure()).toEqual({ kind: 'unattributable', reason: 'duplicate-name', test });
    stdout = JSON.stringify({ ...report, failedTests: [test], passedTests: [] });
    expect(await failure()).toEqual({ kind: 'unattributable', reason: 'invalid-report' });
    stdout = JSON.stringify({ ...report, failedTests: [test] });
    expect(await failure()).toEqual({ kind: 'attributed', tests: [test] });
    await put('crates/a/tests/e2e.rs', '#[test] fn e2e_fails() {}');
    const executable = join(env.cwd, 'target/debug/deps/e2e-1234');
    stdout = [
      JSON.stringify({ reason: 'compiler-artifact', executable,
        target: { name: 'e2e', kind: ['test'], doc: false, src_path: join(env.cwd, 'crates/a/tests/e2e.rs') } }),
      JSON.stringify({ type: 'suite', event: 'started', test_count: 1 }),
      JSON.stringify({ type: 'test', event: 'started', name: 'e2e_fails' }),
      JSON.stringify({ type: 'test', event: 'failed', name: 'e2e_fails',
        stdout: "thread 'e2e_fails' panicked at crates/a/tests/e2e.rs:1:1:\nassertion failed" }),
      JSON.stringify({ type: 'suite', event: 'failed', passed: 0, failed: 1, ignored: 0 }),
    ].join('\n');
    stderr = '     Running tests/e2e.rs (target/debug/deps/e2e-1234)';
    spec.target.commands.testRunner = 'cargo';
    expect(await failure()).toEqual({ kind: 'attributed', tests: [{ path: 'crates/a/tests/e2e.rs', name: 'e2e_fails' }] });
  } finally {
    commands.mockRestore();
  }
});

it('requires complete passing identities on protected runs and validates them whenever supplied', async () => {
  const { spec, verify } = await fixture();
  spec.target.commands = { build: 'build', test: 'tests', testRunner: 'json' };
  const report = { total: 1, passed: 1, failed: 0, skipped: 0 };
  const requiredTests = [{ path: 'index.test.js', name: 'the answer' }];
  let stdout = JSON.stringify(report);
  const commands = scriptCommands(async ({ command, args }) => ({
    stdout: isOxlintCheck(command, args) ? '{"diagnostics":[]}' : command === 'tests' ? stdout : '',
  }));
  try {
    expect((await verify()).at(-1)?.passed).toBe(true);
    const pinned = async () => (await verify('cold', { requiredTests })).at(-1);
    expect(await pinned()).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Missing passedTests') });
    stdout = JSON.stringify({ ...report, passedTests: [] });
    expect((await verify()).at(-1)?.diagnostics).toContain('Incomplete passedTests');
    stdout = JSON.stringify({ ...report, passedTests: [{ path: 'outside.js', name: 'the answer' }] });
    expect((await verify()).at(-1)?.diagnostics).toContain('Invalid path in passedTests');
    stdout = JSON.stringify({ ...report, passedTests: requiredTests });
    expect(await pinned()).toMatchObject({ passed: true });
  } finally {
    commands.mockRestore();
  }
});

it('binds protected reproducers to passing cargo identities through the sandbox', async () => {
  const { spec, verify, env, put } = await fixture();
  await put('crates/a/src/lib.rs', 'pub fn add() {}');
  spec.target.commands = { build: 'build', test: 'tests', testRunner: 'cargo' };
  const requiredTests = [{ path: 'crates/a/src/lib.rs', name: 'tests::unit_ok' }];
  const stdout = [
    JSON.stringify({ reason: 'compiler-artifact', executable: join(env.cwd, 'target/debug/deps/a-1'),
      target: { name: 'a', kind: ['lib'], doc: true, src_path: join(env.cwd, 'crates/a/src/lib.rs') } }),
    JSON.stringify({ type: 'suite', event: 'started', test_count: 1 }),
    JSON.stringify({ type: 'test', event: 'started', name: 'tests::unit_ok' }),
    JSON.stringify({ type: 'test', event: 'ok', name: 'tests::unit_ok' }),
    JSON.stringify({ type: 'suite', event: 'ok', passed: 1, failed: 0, ignored: 0 }),
  ].join('\n');
  const stderr = '     Running unittests src/lib.rs (target/debug/deps/a-1)';
  const commands = scriptCommands(async ({ command, args }) => {
    if (isOxlintCheck(command, args)) return { stdout: '{"diagnostics":[]}' };
    return command === 'tests' ? { stdout, stderr } : {};
  });
  try {
    expect((await verify('cold', { requiredTests })).find(gate => gate.name === 'cold-test')).toMatchObject({ name: 'cold-test', passed: true });
    expect((await verify('cold', { requiredTests: [{ ...requiredTests[0], name: 'absent' }] })).find(gate => gate.name === 'cold-test')).toMatchObject({
      name: 'cold-test', passed: false, diagnostics: expect.stringContaining('Expected one passing reproducer'),
    });
  } finally {
    commands.mockRestore();
  }
});

it('waives an empty suite only at its declared stage, never skipped or malformed evidence', async () => {
  const { spec, verify } = await fixture();
  spec.target.commands = { build: 'build', test: 'tests', testRunner: 'json' };
  let stdout = '{"total":0,"passed":0,"failed":0,"skipped":0}';
  const commands = scriptCommands(async ({ command, args }) => ({
    stdout: isOxlintCheck(command, args) ? '{"diagnostics":[]}' : command === 'tests' ? stdout : '',
  }));
  try {
    expect((await verify()).find(gate => gate.name === 'workspace-test')).toMatchObject({ passed: false, diagnostics: expect.stringContaining('No tests passed') });
    spec.policy.waivers.push({ id: 'w', scope: 'zero-tests:stage4', approvedBy: 'lead', reason: 'reviewed' });
    expect((await verify()).find(gate => gate.name === 'workspace-test')).toMatchObject({ passed: true, waiver: 'w', diagnostics: expect.stringContaining('waived by w') });
    expect((await verify('cold', { stage: 4 })).find(gate => gate.name === 'cold-test')).toMatchObject({ passed: true, waiver: 'w' });
    expect((await verify('cold')).find(gate => gate.name === 'cold-test')).toMatchObject({ name: 'cold-test', passed: false });
    for (stdout of ['{"total":1,"passed":0,"failed":0,"skipped":1}', '1 passed']) {
      expect((await verify()).find(gate => gate.name === 'workspace-test')).toMatchObject({ name: 'workspace-test', passed: false });
    }
  } finally {
    commands.mockRestore();
  }
});

for (const scope of Object.keys(scopeGates) as Verification['scope'][]) describe(scope, () => {
  let spec: Spec;
  let subject: Verification;
  let evidence: Gate[];

  beforeAll(async () => {
    const root = await mkdtemp(resolve('.gate-corpus-'));
    const commands = scriptCommands(async ({ command, args, cwd, env }) => {
      if (isOxlintCheck(command, args)) return { stdout: '{"diagnostics":[]}' };
      const expected = join(env!.AAMF_ORACLE_DIR!, 'expected');
      switch (command) {
        case 'capture': await writeFile(expected, await readFile(join(cwd, 'expected'))); break;
        case 'compare':
        case 'differential':
          return { exitCode: await readFile(join(cwd, 'value.js'), 'utf8') === await readFile(expected, 'utf8') ? 0 : 1 };
        case 'mutate': await writeFile(join(cwd, 'value.js'), '41'); break;
        case 'boundary': expect(env?.AAMF_UNIT_ID).toBe('lib'); break;
        case 'tests': return { stdout: JSON.stringify({ total: 1, passed: 1, skipped: 0, failed: 0 }) };
        case 'build':
        case 'lint lib':
        case 'lint':
        case 'format':
        case 'policy': break;
        default: throw new Error(`Unexpected command: ${command}`);
      }
      return {};
    });
    try {
      const sourceRoot = join(root, 'source');
      const cwd = join(root, 'target');
      await mkdir(sourceRoot);
      await mkdir(cwd);
      await writeFile(join(sourceRoot, 'expected'), '42');
      await writeFile(join(cwd, 'value.js'), '42');
      const scoped = scope === 'task' || scope === 'unit';
      spec = schema.parse({
        projectName: 'value', source: { language: 'typescript', path: sourceRoot },
        target: { language: 'javascript', outputPath: cwd, commands: {
          build: 'build', unitBoundaryCheck: 'boundary', test: 'tests', testRunner: 'json',
          lint: scoped ? 'lint {unit}' : 'lint', format: 'format',
        } },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: true } },
        oracle: {
          captureCommand: 'capture', verifyCommand: 'compare',
          differentialCommand: 'differential',
        },
      });
      const env = { cwd, sourceRoot, signal: new AbortController().signal };
      subject = {
        ...env, scope, tree: (await snapshot(cwd, await files(cwd), 'sha1')).tree, profile: verificationProfile(spec),
        baseline: await captureBaseline(spec, env),
        unit: scoped ? unit.parse({
          id: 'lib', root: '.', contract: 'value', publicBoundary: true,
          tasks: [{ id: 'answer', paths: ['value.js'], sources: ['expected'], description: 'Export answer' }],
        }) : undefined,
      };
      evidence = await createVerify(spec)(subject);
    } finally {
      commands.mockRestore();
      await rm(root, { force: true, recursive: true });
    }
  });

  it('runs the exact applicable suite and awards scoped assurance', () => {
    expect(evidence, JSON.stringify(evidence)).toMatchObject(scopeGates[scope].map(name => ({ name, passed: true })));
    expect(assess(spec, subject, evidence)).toBe(assurance[scope]);
  });

  it.each(scopeGates[scope])('blocks missing or failed %s', name => {
    expect(assess(spec, subject, evidence.filter(gate => gate.name !== name))).toBe('blocked');
    const rejected = evidence.map(gate => gate.name === name ? { ...gate, passed: false } : gate);
    expect(assess(spec, subject, rejected)).toBe('blocked');
  });
});

it('requires per-unit build gates at scaffold scope when unitBuild and units are configured', () => {
  const spec = schema.parse({
    projectName: 'rust-ws',
    source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'rust' },
  });
  expect(requiredGates(spec, {
    scope: 'scaffold',
    units: [
      { id: 'core', root: 'crates/core', contract: 'core', dependsOn: [], wiring: {}, tasks: [{ id: 't1', description: 'd', sources: ['a.ts'], paths: ['crates/core/src/lib.rs'], dependsOn: [], obligations: [] }] },
      { id: 'app', root: 'crates/app', contract: 'app', dependsOn: ['core'], wiring: {}, tasks: [{ id: 't2', description: 'd', sources: ['b.ts'], paths: ['crates/app/src/lib.rs'], dependsOn: [], obligations: [] }] },
    ],
  })).toEqual(['manifest-policy', 'scaffold-build', 'scaffold-unit-build:core', 'scaffold-unit-build:app']);
});

it('creates a scoped formatter only when the pack provides one and format command is not overridden', async () => {
  const root = await mkdtemp(resolve('.format-'));
  try {
    const sourceRoot = join(root, 'source');
    const cwd = join(root, 'target');
    await mkdir(sourceRoot);
    await mkdir(join(cwd, 'crates/a/src'), { recursive: true });
    await mkdir(join(cwd, 'crates/b/src'), { recursive: true });
    await writeFile(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["crates/a", "crates/b"]\n');
    await writeFile(join(cwd, 'crates/a/Cargo.toml'), '[package]\nname = "a"\nversion = "0.1.0"\n');
    await writeFile(join(cwd, 'crates/b/Cargo.toml'), '[package]\nname = "b"\nversion = "0.1.0"\n');
    await writeFile(join(cwd, 'crates/a/src/lib.rs'), 'pub fn a( ) {}\n');
    await writeFile(join(cwd, 'crates/b/src/lib.rs'), 'pub fn b( ) {}\n');
    const makeSpec = (language: string, commands: Record<string, string> = {}) => schema.parse({
      projectName: 'fmt',
      source: { path: sourceRoot, language: 'typescript' },
      target: { outputPath: cwd, language, commands },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    expect(createFormat(makeSpec('javascript'))).toBeUndefined();
    expect(createFormat(makeSpec('rust', { format: 'custom-fmt --check' }))).toBeUndefined();
    const formatter = createFormat(makeSpec('rust'))!;
    expect(formatter.canFormat(['README.md'])).toBe(false);
    expect(formatter.canFormat(['crates/a/src/lib.rs'])).toBe(true);
    const seen: string[] = [];
    const commands = scriptCommands(async request => {
      seen.push(request.args?.length ? [request.command, ...request.args].join(' ') : request.command);
      await writeFile(join(request.cwd, 'crates/a/src/lib.rs'), 'pub fn a() {}\n');
      await writeFile(join(request.cwd, 'crates/b/src/lib.rs'), 'should not copy back\n');
      return {};
    });
    try {
      await formatter.run({ cwd, paths: ['crates/a/src/lib.rs'], signal: new AbortController().signal });
    } finally {
      commands.mockRestore();
    }
    expect(seen).toEqual([`cargo fmt --manifest-path ${preservesPosixMode() ? "'crates/a/Cargo.toml'" : 'crates/a/Cargo.toml'}`]);
    expect(await readFile(join(cwd, 'crates/a/src/lib.rs'), 'utf8')).toBe('pub fn a() {}\n');
    expect(await readFile(join(cwd, 'crates/b/src/lib.rs'), 'utf8')).toBe('pub fn b( ) {}\n');

    const failed = scriptCommands(async () => ({ exitCode: 1, stderr: 'syntax error' }));
    try {
      await expect(formatter.run({ cwd, paths: ['crates/a/src/lib.rs'], signal: new AbortController().signal }))
        .resolves.toBeUndefined();
    } finally {
      failed.mockRestore();
    }

    const timedOut = vi.spyOn(SandboxService.prototype, 'exec').mockImplementation(async request => {
      await writeFile(join(request.cwd, 'crates/a/src/lib.rs'), 'partial write\n');
      return { durationMs: 10, timedOut: true, cancelled: false, exitCode: -1, signal: 'SIGTERM', stdout: '', stderr: '' };
    });
    try {
      await expect(formatter.run({ cwd, paths: ['crates/a/src/lib.rs', 'README.md'], signal: new AbortController().signal }))
        .resolves.toBeUndefined();
      expect(await readFile(join(cwd, 'crates/a/src/lib.rs'), 'utf8')).toBe('pub fn a() {}\n');
    } finally {
      timedOut.mockRestore();
    }

    const symlinked = scriptCommands(async request => {
      await writeFile(join(request.cwd, 'secret.txt'), 'secret\n');
      await unlink(join(request.cwd, 'crates/a/src/lib.rs'));
      await symlink(join(request.cwd, 'secret.txt'), join(request.cwd, 'crates/a/src/lib.rs'));
      return {};
    });
    try {
      await expect(formatter.run({ cwd, paths: ['crates/a/src/lib.rs'], signal: new AbortController().signal }))
        .resolves.toBeUndefined();
      expect(await readFile(join(cwd, 'crates/a/src/lib.rs'), 'utf8')).toBe('pub fn a() {}\n');
    } finally {
      symlinked.mockRestore();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
