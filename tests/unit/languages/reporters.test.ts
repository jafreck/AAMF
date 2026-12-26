import '../../shared/memory-workspace-fs.ts';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { resolveReporter, runTestsWithReporter, type ToolJob } from '../../../src/languages/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';

function tests(
  job: ToolJob,
  command: string,
  runner: string,
  vars: Record<string, string>,
) {
  const adapter = resolveReporter(runner);
  if (!adapter) throw new Error(`Unsupported test runner: ${runner}`);
  return runTestsWithReporter(job, command, adapter, vars);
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

function cargoJob(cwd: string, paths: readonly string[], stdout: string, stderr: string) {
  const commands: string[] = [];
  const job: ToolJob = {
    root: cwd, cwd, paths,
    async run(command) {
      commands.push(command);
      return { stdout, stderr, exitCode: 0 };
    },
  };
  return { job, commands };
}

async function fixture() {
  const cwd = await mkdtemp(resolve('.reports-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return { cwd };
}

it.each([
  ['node', node, ''], ['cargo', cargo, ''], ['go', go, ''], ['jest', jest, '.json'],
  ['vitest', jest, '.json'], ['pytest', junit, '.xml'], ['dotnet', trx, '.trx'], ['junit', junit, '.xml'],
  ['json', (n: number) => JSON.stringify({ total: n, passed: Math.min(1, n), skipped: 0, failed: 0 }), ''],
] as const)('validates %s test evidence', async (runner, report, suffix) => {
  const { cwd } = await fixture();
  const run = (value: string) => {
    const job: ToolJob = {
      root: cwd, cwd, paths: [],
      async run(_command, _vars, options) {
        if (suffix) await writeFile(join(options!.reports!, `result${suffix}`), value);
        return { stdout: suffix ? '' : value, exitCode: 0 };
      },
    };
    return tests(job, 'wrapper', runner, {});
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
  await expect(run(report(2))).rejects.toThrow();
  await expect(run('')).rejects.toThrow();
  await expect(run('1 passed')).rejects.toThrow();
});

it('rejects stale, linked or contradictory XML evidence from a previous command', async () => {
  const { cwd } = await fixture();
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
  }, 'pytest', 'pytest', {});
  await expect(run('link')).rejects.toThrow(/link/);
  await expect(run('stale')).rejects.toThrow(/Missing/);
  await expect(run('wrong')).rejects.toThrow(/Inconsistent|inconsistent/);
});

it('counts only new Maven Surefire reports and distinguishes skipped cases from passes', async () => {
  const { cwd } = await fixture();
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
  }, 'mvn -B test', 'junit', {});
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
  const { cwd } = await fixture();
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
  for (let i = 0; i < 2; i++) await expect(tests(job, original, runner, {})).resolves.toContain('1 passed');
  expect(reports.size).toBe(2);
});

it('adds cargo JSON messages only when missing and keeps other adapters unchanged', async () => {
  const { cwd } = await fixture();
  const explicit = cargoJob(cwd, [], cargo(1), '');
  await expect(tests(explicit.job, 'cargo +nightly test --workspace --message-format=json -- -Z unstable-options --format json',
    'cargo', {})).resolves.toContain('1 passed');
  expect(explicit.commands).toEqual(['cargo +nightly test --workspace --message-format=json -- -Z unstable-options --format json']);
  const plain = cargoJob(cwd, [], cargo(1), '');
  await expect(tests(plain.job, 'cargo +nightly test', 'cargo', {})).resolves.toContain('1 passed');
  expect(plain.commands).toEqual(['cargo +nightly test --message-format=json']);
  const goRunner = cargoJob(cwd, [], go(1), '');
  await expect(tests(goRunner.job, 'go test ./...', 'go', {})).resolves.toContain('1 passed');
  expect(goRunner.commands).toEqual(['go test -json ./...']);
});
