import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../src/configuration.ts';
import { tests } from '../src/languages/reporters.ts';
import type { ToolJob } from '../src/languages/model.ts';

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
  const cwd = await mkdtemp(resolve('.m4-reports-'));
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
  await expect(run(report(0))).rejects.toThrow(/No tests passed/);
  spec.policy.waivers.push({ id: 'empty', scope: 'zero-tests:stage5', approvedBy: 'ops', reason: 'no tests yet' });
  await expect(run(report(0))).resolves.toContain('waived by empty');
  await expect(run(report(2))).rejects.toThrow();
  await expect(run('')).rejects.toThrow();
  await expect(run('1 passed')).rejects.toThrow();
  expect(waivers).toEqual(['empty']);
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

it('executes native Node reporting without counting a loaded file as a test', async () => {
  const { cwd, spec } = await fixture();
  const run = () => tests({
    cwd, root: cwd, paths: [],
    async run(command, vars) {
      expect(command).toContain('--test-reporter=');
      const stdout = execFileSync(process.execPath, ['--test', `--test-reporter=${vars!.AAMF_NODE_REPORTER}`],
        { cwd, encoding: 'utf8' });
      return { stdout, exitCode: 0 };
    },
  }, spec, 'node --test', 'node', {}, 'stage4');
  await writeFile(join(cwd, 'empty.test.mjs'), 'void 0;');
  await expect(run()).rejects.toThrow(/No tests passed/);
  await writeFile(join(cwd, 'real.test.mjs'), `import { test } from 'node:test'; test('adds', () => {});`);
  await expect(run()).resolves.toContain('1 passed');
});
