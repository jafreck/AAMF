import '../../shared/memory-workspace-fs.ts';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../../src/configuration.ts';
import { resolveReporter, runTestsWithReporter, type ToolJob } from '../../../src/languages/index.ts';
import type { Spec } from '../../../src/configuration.ts';
import { GateFailure } from '../../../src/verification/findings.ts';
import { preservesPosixMode } from '../../../src/platform.ts';

function tests(
  job: ToolJob,
  spec: Spec,
  command: string,
  runner: string,
  vars: Record<string, string>,
  scope: string,
  onWaiver?: (id: string) => void,
) {
  const adapter = resolveReporter(runner);
  if (!adapter) throw new Error(`Unsupported test runner: ${runner}`);
  return runTestsWithReporter(job, spec, command, adapter, vars, scope, onWaiver);
}

const lines = (...events: unknown[]) => events.map(event => JSON.stringify(event)).join('\n');
const node = (n: number) => lines(...(n ? [{ type: 'test:pass',
  data: { name: 'adds', file: 'math.js', line: 4, column: 2, details: { type: 'test' } } }] : []),
{ type: 'test:summary', data: { success: true, counts: { tests: n, passed: n, skipped: 0, todo: 0, failed: 0, cancelled: 0 } } });
const cargo = (n: number) => lines({ type: 'suite', event: 'started', test_count: n },
  ...(n ? [{ type: 'test', name: 'adds', event: 'started' }, { type: 'test', name: 'adds', event: 'ok' }] : []),
  { type: 'suite', event: 'ok', passed: n, failed: 0, ignored: 0 });
const go = (n: number) => lines({ Action: 'start', Package: 'math' },
  ...(n ? [{ Action: 'run', Package: 'math', Test: 'adds' }, { Action: 'pass', Package: 'math', Test: 'adds' }] : []),
  { Action: n === 2 ? 'skip' : 'pass', Package: 'math' });
const jest = (n: number) => JSON.stringify({
  success: true, numFailedTestSuites: 0, numFailedTests: 0, numPassedTests: n, numTotalTests: n, numPendingTests: 0,
  testResults: n ? [{ status: 'passed', assertionResults: [{ status: 'passed' }] }] : [],
});
const junit = (n: number) => `<testsuites tests="${n}"><testsuite tests="${n}" failures="0" skipped="0">
  ${n ? '<testcase name="adds"/>' : ''}
</testsuite></testsuites>`;
const trx = (n: number) => `<TestRun><Results>
  ${n ? '<UnitTestResult executionId="001" testName="adds" outcome="Passed"/>' : ''}
</Results><ResultSummary outcome="Completed"><Counters total="${n}" passed="${n}" failed="0"/></ResultSummary></TestRun>`;

function cargoSuite(tests: { name: string; event: 'ok' | 'failed' | 'ignored'; stdout?: string }[]): Record<string, unknown>[] {
  return [
    { type: 'suite', event: 'started', test_count: tests.length },
    ...tests.flatMap(({ name, event, stdout }) => [
      { type: 'test', event: 'started', name },
      { type: 'test', event, name, ...(stdout === undefined ? {} : { stdout }) },
    ]),
    {
      type: 'suite', event: tests.some(test => test.event === 'failed') ? 'failed' : 'ok',
      passed: tests.filter(test => test.event === 'ok').length,
      failed: tests.filter(test => test.event === 'failed').length,
      ignored: tests.filter(test => test.event === 'ignored').length,
    },
  ];
}

function cargoWorkspace(cwd: string) {
  const sources = { unit: 'crates/a/src/lib.rs', integration: 'crates/a/tests/e2e.rs' };
  const artifact = (name: string, kind: string[], source: string, executable: string | null, doc = false) => ({
    reason: 'compiler-artifact',
    target: { name, kind, src_path: join(cwd, source), doc },
    executable,
  });
  const artifacts = [
    artifact('a', ['lib'], sources.unit, null, true),
    artifact('a', ['lib'], sources.unit, join(cwd, 'target/debug/deps/a-1111'), true),
    artifact('e2e', ['test'], sources.integration, join(cwd, 'target/debug/deps/e2e-2222')),
    { reason: 'build-finished', success: true },
  ];
  const targets = {
    unit: '     Running unittests src/lib.rs (target/debug/deps/a-1111)',
    integration: '     Running tests/e2e.rs (target/debug/deps/e2e-2222)',
    doc: '   Doc-tests a',
  };
  return {
    sources, artifacts,
    stdout: (events: unknown[]) => lines(...artifacts, ...events),
    stderr: (...names: (keyof typeof targets)[]) => names.map(name => targets[name]).join('\n'),
  };
}

function cargoJob(cwd: string, paths: readonly string[], stdout: string, stderr: string, exitCode = 0) {
  const commands: string[] = [];
  const job: ToolJob = {
    root: cwd, cwd, paths,
    async run(command, _vars, options) {
      commands.push(command);
      if (!exitCode) return { stdout, stderr, exitCode };
      throw new GateFailure(`Exit ${exitCode}`, [], exitCode, options?.failedTests?.(stdout, stderr));
    },
  };
  return { job, commands };
}

async function fixture() {
  const spec = schema.parse({ projectName: 'math', source: { language: 'ts', path: '.' },
    target: { language: 'js', outputPath: 'out' } });
  const cwd = await mkdtemp(resolve('.reports-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return { cwd, spec };
}

it.each([
  ['node', node, ''], ['cargo', cargo, ''], ['go', go, ''], ['jest', jest, '.json'],
  ['vitest', jest, '.json'], ['pytest', junit, '.xml'], ['dotnet', trx, '.trx'], ['junit', junit, '.xml'],
  ['json', (n: number) => JSON.stringify({ total: n, passed: Math.min(1, n), skipped: 0, failed: 0 }), ''],
] as const)('validates %s test evidence', async (runner, report, suffix) => {
  const { cwd, spec } = await fixture();
  const waivers: string[] = [];
  const run = (value: string) => {
    const job: ToolJob = {
      root: cwd, cwd, paths: [],
      async run(_command, _vars, options) {
        if (suffix) await writeFile(join(options!.reports!, `result${suffix}`), value);
        return { stdout: suffix ? '' : value, exitCode: 0 };
      },
    };
    return tests(job, spec, 'wrapper', runner, {}, 'stage5', id => waivers.push(id));
  };
  await expect(run(report(1))).resolves.toContain('1 passed');
  if (runner === 'cargo' || runner === 'go') {
    await expect(run(report(1).split('\n').slice(0, -1).join('\n'))).rejects.toThrow();
  }
  if (runner === 'vitest') {
    await expect(run(report(1).replace('"status":"passed"', '"status":"failed"'))).rejects.toThrow();
  }
  if (runner === 'pytest') {
    await expect(run('<testsuite tests="2"><testcase name="one"/></testsuite>')).rejects.toThrow();
  }
  await expect(run(report(0))).rejects.toThrow(/No tests passed/);
  spec.policy.waivers.push({ id: 'empty', scope: 'zero-tests:stage5', approvedBy: 'ops', reason: 'no tests yet' });
  await expect(run(report(0))).resolves.toContain('waived by empty');
  await expect(run(report(2))).rejects.toThrow();
  await expect(run('')).rejects.toThrow();
  await expect(run('1 passed')).rejects.toThrow();
  expect(waivers).toEqual(['empty']);
});

it('requires an intact Node report and a candidate file to attribute a failed assertion', async () => {
  const { cwd, spec } = await fixture();
  const failure = (path: string) => ({ type: 'test:fail', data: { name: 'adds', file: join(cwd, path),
    details: { type: 'test', error: { failureType: 'testCodeFailure', cause: { code: 'ERR_ASSERTION' } } } } });
  const pass = { type: 'test:pass', data: { name: 'subtracts', file: join(cwd, 'math.js'), details: { type: 'test' } } };
  const summary = { type: 'test:summary', data: { success: false,
    counts: { tests: 2, passed: 1, skipped: 0, todo: 0, failed: 1, cancelled: 0 } } };
  const failed = failure('math.js');
  await tests({
    cwd, root: cwd, paths: ['math.js'],
    async run(_command, _vars, options) {
      const identify = options?.failedTests;
      if (!identify) throw new Error('Missing assertion reporter');
      expect(identify(lines(pass, failed, summary))).toEqual({ kind: 'attributed', tests: [{ path: 'math.js', name: 'adds' }] });
      const ambiguous = { ...pass, data: { ...pass.data, name: failed.data.name } };
      expect(identify(lines(ambiguous, failed, summary))).toEqual({
        kind: 'unattributable', reason: 'duplicate-name', test: { path: 'math.js', name: 'adds' },
      });
      for (const failureType of ['testCodeFailure', 'hookFailed', 'testFileFailure']) {
        const crash = { type: 'test:fail', data: { ...failed.data, details: { type: 'test', error: { failureType } } } };
        expect(identify(lines(pass, crash, summary))).toEqual({ kind: 'unattributable', reason: 'non-assertion' });
      }
      for (const invalid of [lines(pass, failure('untracked.js'), summary), lines(failed, summary), lines(pass, failed),
        `${lines(pass, failed, summary)}\n{`]) {
        expect(identify(invalid)).toEqual({ kind: 'unattributable', reason: 'invalid-report' });
      }
      return { stdout: node(1), exitCode: 0 };
    },
  }, spec, 'wrapper', 'node', {}, 'stage5');
});

it('rejects stale, linked or contradictory XML evidence from a previous command', async () => {
  const { cwd, spec } = await fixture();
  const stale = join(cwd, 'stale.xml');
  await writeFile(stale, junit(1));
  const run = (kind: string) => tests({
    cwd, root: cwd, paths: [],
    async run(command, _, options) {
      expect(command).toContain('--junitxml=');
      const file = join(options!.reports!, 'report.xml');
      if (kind === 'link') await symlink(stale, file);
      if (kind === 'wrong') await writeFile(file, junit(1).replace('skipped="0"', 'skipped="1"'));
      return { stdout: 'passed', exitCode: 0 };
    },
  }, spec, 'pytest', 'pytest', {}, 'stage4');
  await expect(run('link')).rejects.toThrow(/link/);
  await expect(run('stale')).rejects.toThrow(/Missing/);
  await expect(run('wrong')).rejects.toThrow(/Inconsistent|inconsistent/);
});

it('counts only new Maven Surefire reports and distinguishes skipped cases from passes', async () => {
  const { cwd, spec } = await fixture();
  const reports = join(cwd, 'module/target/surefire-reports');
  await mkdir(reports, { recursive: true });
  await writeFile(join(reports, 'TEST-old.xml'), junit(1));
  const run = (fresh: boolean) => tests({
    cwd, root: cwd, paths: [],
    async run() {
      if (fresh) {
        await writeFile(join(reports, 'TEST-new.xml'), `<testsuite tests="2" skipped="1">
          <testcase name="passes"/><testcase name="pending"><skipped/></testcase>
        </testsuite>`);
        await writeFile(join(reports, 'metadata.xml'), 'unrelated');
      }
      return { stdout: '', exitCode: 0 };
    },
  }, spec, 'mvn -B test', 'junit', {}, 'stage4');
  await expect(run(false)).rejects.toThrow(/Missing/);
  await expect(run(true)).resolves.toBe('junit: 1 passed, 1 skipped');
  await expect(run(false)).rejects.toThrow(/Missing/);
});

it.each([
  ['vitest', 'npx vitest run', '--reporter=json', '--outputFile', 'tests.json', jest(1)],
  ['jest', 'jest --json', '--json', '--outputFile', 'tests.json', jest(1)],
  ['dotnet', 'dotnet test', '--logger trx', '--results-directory', 'tests.trx', trx(1)],
  ['junit', 'ctest --test-dir build', '--output-junit', '--test-dir build', 'tests.xml', junit(1)],
])('routes %s evidence into a fresh directory without duplicating flags', async (runner, original, flag, output, file, data) => {
  const { cwd, spec } = await fixture();
  const reports = new Set<string>();
  const job: ToolJob = {
    cwd, root: cwd, paths: [],
    async run(command, _, options) {
      expect(command.split(flag)).toHaveLength(2);
      expect(command).toContain(output);
      expect(command).toContain(preservesPosixMode() ? '$AAMF_TEST_REPORT_DIR' : '%AAMF_TEST_REPORT_DIR%');
      reports.add(options!.reports!);
      await writeFile(join(options!.reports!, file), data);
      return { stdout: '', exitCode: 0 };
    },
  };
  for (let i = 0; i < 2; i++) await expect(tests(job, spec, original, runner, {}, 'stage5')).resolves.toContain('1 passed');
  expect(reports.size).toBe(2);
});

it('reports cargo passing identities for unit, integration and doctest targets', async () => {
  const { cwd, spec } = await fixture();
  const workspace = cargoWorkspace(cwd);
  const paths = [workspace.sources.unit, workspace.sources.integration];
  const events = [
    ...cargoSuite([{ name: 'tests::unit_ok', event: 'ok' }, { name: 'tests::unit_ignored', event: 'ignored' }]),
    ...cargoSuite([{ name: 'e2e_ok', event: 'ok' }]),
    ...cargoSuite([{ name: 'crates/a/src/lib.rs - add (line 3)', event: 'ok' }]),
  ];
  const stdout = workspace.stdout(events);
  const stderr = workspace.stderr('unit', 'integration', 'doc');
  const requiredTests = [
    { path: 'crates/a/src/lib.rs', name: 'tests::unit_ok' },
    { path: 'crates/a/tests/e2e.rs', name: 'e2e_ok' },
    { path: 'crates/a/src/lib.rs', name: 'crates/a/src/lib.rs - add (line 3)' },
  ];
  const { job, commands } = cargoJob(cwd, paths, stdout, stderr);
  await expect(tests({ ...job, requiredTests }, spec, 'cargo +nightly test --workspace -- -Z unstable-options --format json', 'cargo', {}, 'stage5'))
    .resolves.toBe('cargo: 3 passed, 1 skipped');
  expect(commands).toEqual(['cargo +nightly test --workspace --message-format=json -- -Z unstable-options --format json']);

  const fallback = cargoJob(cwd, paths, lines(...events), stderr);
  await expect(tests({ ...fallback.job, requiredTests }, spec, 'cargo +nightly test', 'cargo', {}, 'stage5'))
    .resolves.toBe('cargo: 3 passed, 1 skipped');

  for (const missing of [
    [{ path: 'crates/a/tests/e2e.rs', name: 'missing' }],
    [{ path: 'crates/a/src/lib.rs', name: 'tests::unit_ignored' }],
  ]) {
    const absent = cargoJob(cwd, paths, stdout, stderr);
    await expect(tests({ ...absent.job, requiredTests: missing }, spec, 'cargo +nightly test', 'cargo', {}, 'stage5'))
      .rejects.toThrow(/Expected one passing reproducer/);
  }

  const legacy = cargoJob(cwd, [], cargo(1), '');
  await expect(tests({ ...legacy.job, requiredTests: [{ path: 'crates/a/src/lib.rs', name: 'tests::unit_ok' }] }, spec, 'cargo +nightly test', 'cargo', {}, 'stage5')).rejects.toThrow(/Missing passedTests/);
});

it('attributes cargo failures from target paths, stderr fallback and panicked-at locations', async () => {
  const { cwd, spec } = await fixture();
  const workspace = cargoWorkspace(cwd);
  const paths = [workspace.sources.unit, workspace.sources.integration];
  const panic = "thread 'e2e_bad' panicked at crates/a/tests/e2e.rs:4:16:\nassertion failed";
  const failed = [
    ...cargoSuite([{ name: 'tests::unit_ok', event: 'ok' }]),
    ...cargoSuite([
      { name: 'e2e_ok', event: 'ok' },
      { name: 'e2e_bad', event: 'failed', stdout: panic },
      { name: 'e2e_worse', event: 'failed', stdout: "thread 'e2e_worse' panicked at crates/a/tests/e2e.rs:8:16:\nassertion failed" },
      { name: 'e2e_ignored', event: 'ignored' },
    ]),
  ];
  const attributed = [
    { path: 'crates/a/tests/e2e.rs', name: 'e2e_bad' },
    { path: 'crates/a/tests/e2e.rs', name: 'e2e_worse' },
  ];
  const single = [{ path: 'crates/a/tests/e2e.rs', name: 'e2e_bad' }];
  const failure = async (stdout: string, stderr: string, jobPaths = paths) => {
    const { job } = cargoJob(cwd, jobPaths, stdout, stderr, 101);
    return tests(job, spec, 'cargo +nightly test --workspace -- -Z unstable-options --format json', 'cargo', {}, 'stage5')
      .catch(error => error);
  };
  expect(await failure(workspace.stdout(failed), workspace.stderr('unit', 'integration'))).toMatchObject({
    exitCode: 101, attribution: { kind: 'attributed', tests: attributed },
  });

  const unit = workspace.stdout(cargoSuite([
    { name: 'tests::unit_ok', event: 'ok' },
    { name: 'tests::unit_bad', event: 'failed', stdout: 'panicked at crates/a/src/lib.rs:13:21:\nassertion failed' },
  ]));
  expect(await failure(unit, workspace.stderr('unit'))).toMatchObject({
    attribution: { kind: 'attributed', tests: [{ path: 'crates/a/src/lib.rs', name: 'tests::unit_bad' }] },
  });

  const panicOnly = lines(...cargoSuite([{ name: 'e2e_bad', event: 'failed', stdout: panic }]));
  expect(await failure(panicOnly, '')).toMatchObject({ attribution: { kind: 'attributed', tests: single } });

  const stderrOnly = lines(...cargoSuite([{ name: 'e2e_bad', event: 'failed' }]));
  expect(await failure(stderrOnly, workspace.stderr('integration'))).toMatchObject({
    attribution: { kind: 'attributed', tests: single },
  });
});

it('rejects malformed or incomplete cargo evidence and duplicate identities', async () => {
  const { cwd, spec } = await fixture();
  const workspace = cargoWorkspace(cwd);
  const paths = [workspace.sources.unit, workspace.sources.integration];
  const panic = "thread 'e2e_bad' panicked at crates/a/tests/e2e.rs:4:16:\nassertion failed";
  const suite = cargoSuite([{ name: 'e2e_bad', event: 'failed', stdout: panic }]);
  const full = workspace.stdout(suite);
  const attribution = async (stdout: string, stderr: string, jobPaths = paths) => {
    const { job } = cargoJob(cwd, jobPaths, stdout, stderr, 101);
    const error = await tests(job, spec, 'cargo +nightly test', 'cargo', {}, 'stage5').catch(error => error);
    return error.attribution;
  };
  expect(await attribution(full, workspace.stderr('integration'))).toEqual({
    kind: 'attributed', tests: [{ path: 'crates/a/tests/e2e.rs', name: 'e2e_bad' }],
  });
  expect(await attribution(full, workspace.stderr('unit', 'integration'))).toEqual({ kind: 'unattributable', reason: 'invalid-report' });
  expect(await attribution(full, workspace.stderr('integration'), [])).toEqual({ kind: 'unattributable', reason: 'invalid-report' });
  expect(await attribution(`${full}\n{"type":`, workspace.stderr('integration'))).toEqual({ kind: 'unattributable', reason: 'invalid-report' });
  expect(await attribution(workspace.stdout(suite.slice(0, -1)), workspace.stderr('integration')))
    .toEqual({ kind: 'unattributable', reason: 'invalid-report' });

  const inconsistent = cargoSuite([{ name: 'e2e_bad', event: 'failed', stdout: panic }]);
  inconsistent[inconsistent.length - 1] = { ...inconsistent[inconsistent.length - 1], passed: 1 };
  expect(await attribution(workspace.stdout(inconsistent), workspace.stderr('integration'))).toEqual({
    kind: 'unattributable', reason: 'invalid-report',
  });

  const nameless = suite.map(event => event.type === 'test' && event.event === 'failed' ? { ...event, name: '' } : event);
  expect(await attribution(workspace.stdout(nameless), workspace.stderr('integration'))).toEqual({
    kind: 'unattributable', reason: 'invalid-report',
  });

  const anonymous = lines(...cargoSuite([{ name: 'e2e_bad', event: 'failed' }]));
  expect(await attribution(anonymous, '')).toEqual({ kind: 'unattributable', reason: 'no-identities' });

  const duplicateArtifact = (executable: string) => ({
    reason: 'compiler-artifact',
    target: { name: 'a', kind: ['lib'], src_path: join(cwd, workspace.sources.unit), doc: false },
    executable: join(cwd, `target/debug/deps/${executable}`),
  });
  const duplicateStderr = [
    '     Running unittests src/lib.rs (target/debug/deps/a-one)',
    '     Running unittests src/lib.rs (target/debug/deps/a-two)',
  ].join('\n');
  const duplicate = lines(
    duplicateArtifact('a-one'), duplicateArtifact('a-two'),
    ...cargoSuite([{ name: 'same', event: 'failed', stdout: 'panicked at crates/a/src/lib.rs:1:1:' }]),
    ...cargoSuite([{ name: 'same', event: 'failed', stdout: 'panicked at crates/a/src/lib.rs:1:1:' }]),
  );
  expect(await attribution(duplicate, duplicateStderr, [workspace.sources.unit])).toEqual({
    kind: 'unattributable', reason: 'duplicate-name', test: { path: 'crates/a/src/lib.rs', name: 'same' },
  });

  const duplicatePass = lines(
    duplicateArtifact('a-one'), duplicateArtifact('a-two'),
    ...cargoSuite([{ name: 'same', event: 'ok' }]),
    ...cargoSuite([{ name: 'same', event: 'ok' }]),
  );
  const pass = cargoJob(cwd, [workspace.sources.unit], duplicatePass, duplicateStderr);
  await expect(tests({ ...pass.job, requiredTests: [{ path: 'crates/a/src/lib.rs', name: 'same' }] }, spec, 'cargo test', 'cargo', {}, 'stage5')).rejects.toThrow(/Duplicate test name/);
});

it('adds cargo JSON messages only when missing and keeps other adapters unchanged', async () => {
  const { cwd, spec } = await fixture();
  const explicit = cargoJob(cwd, [], cargo(1), '');
  await expect(tests(explicit.job, spec, 'cargo +nightly test --workspace --message-format=json -- -Z unstable-options --format json',
    'cargo', {}, 'stage5')).resolves.toContain('1 passed');
  expect(explicit.commands).toEqual(['cargo +nightly test --workspace --message-format=json -- -Z unstable-options --format json']);
  const plain = cargoJob(cwd, [], cargo(1), '');
  await expect(tests(plain.job, spec, 'cargo +nightly test', 'cargo', {}, 'stage5')).resolves.toContain('1 passed');
  expect(plain.commands).toEqual(['cargo +nightly test --message-format=json']);
  const goRunner = cargoJob(cwd, [], go(1), '');
  await expect(tests(goRunner.job, spec, 'go test ./...', 'go', {}, 'stage5')).resolves.toContain('1 passed');
  expect(goRunner.commands).toEqual(['go test -json ./...']);
});
