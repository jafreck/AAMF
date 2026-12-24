import { scriptCommands } from '../../shared/sandbox.ts';
import { fixture } from '../../shared/verification.ts';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { unit, type Gate, type Verification } from '../../../src/contracts.ts';
import { schema, verificationProfile, type Spec } from '../../../src/spec.ts';
import { assess, captureBaseline, createVerify, requiredGates } from '../../../src/verification/index.ts';
import { files, snapshot } from '../../../src/verification/tree.ts';
import { gates } from '../../behavior-corpus.ts';

const assurance = {
  scaffold: 'build-only', task: 'tests-only', unit: 'tests-only', workspace: 'differential', cold: 'differential',
};

const isOxlintCheck = (command: string, args?: readonly string[]) => {
  const full = args?.length ? [command, ...args].join(' ') : command;
  return full.includes('oxlint') && full.includes('--format json');
};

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

for (const scope of Object.keys(gates) as Verification['scope'][]) describe(scope, () => {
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
          id: 'lib', root: '.', contract: 'value', mode: 'serial', publicBoundary: true,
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
    expect(evidence, JSON.stringify(evidence)).toMatchObject(gates[scope].map(name => ({ name, passed: true })));
    expect(assess(spec, subject, evidence)).toBe(assurance[scope]);
  });

  it.each(gates[scope])('blocks missing or failed %s', name => {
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
      { id: 'core', root: 'crates/core', contract: 'core', mode: 'serial', dependsOn: [], spine: [], wiring: {}, tasks: [{ id: 't1', description: 'd', sources: ['a.ts'], paths: ['crates/core/src/lib.rs'], dependsOn: [], obligations: [] }] },
      { id: 'app', root: 'crates/app', contract: 'app', mode: 'serial', dependsOn: ['core'], spine: [], wiring: {}, tasks: [{ id: 't2', description: 'd', sources: ['b.ts'], paths: ['crates/app/src/lib.rs'], dependsOn: [], obligations: [] }] },
    ],
  })).toEqual(['manifest-policy', 'scaffold-build', 'scaffold-unit-build:core', 'scaffold-unit-build:app']);
});
