import '../helpers/memory-workspace-fs.ts';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../src/configuration.ts';
import { tests } from '../../src/languages/reporters.ts';
import type { ToolJob } from '../../src/languages/model.ts';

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
      expect(command).toContain('$AAMF_TEST_REPORT_DIR');
      reports.add(options!.reports!);
      await writeFile(join(options!.reports!, file), data);
      return { stdout: '', exitCode: 0 };
    },
  };
  for (let i = 0; i < 2; i++) await expect(tests(job, spec, original, runner, {}, 'stage5')).resolves.toContain('1 passed');
  expect(reports.size).toBe(2);
});
