import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { SaxesParser } from 'saxes';
import { z } from 'zod';
import type { Spec } from '../spec.ts';
import { files, type Job } from '../verification/sandbox.ts';

const count = z.int().nonnegative();
const totals = z.strictObject({ total: count, passed: count, skipped: count, failed: z.literal(0) });
type Totals = z.infer<typeof totals>;
const zero = (): Totals => ({ total: 0, passed: 0, skipped: 0, failed: 0 });

function check(condition: unknown, message = 'Incomplete or inconsistent test evidence'): asserts condition {
  if (!condition) throw new Error(message);
}

// A loaded test file without test() calls also emits a Node "pass". Do not count that synthetic event.
const reporter = `export default async function* report(events) {
  for await (const { type, data } of events) {
    if (type === 'test:stderr' || type === 'test:stdout') process.stderr.write(data.message);
    if (['test:pass', 'test:fail', 'test:summary'].includes(type)) yield JSON.stringify({type, data}) + '\\n';
  }
}`;

function node(output: string) {
  const result = zero();
  let summary = false, loaded = 0;
  for (const line of output.trim().split('\n')) {
    const { type, data } = JSON.parse(line);
    check(!summary);
    if (type === 'test:summary') {
      if (data.file) continue;
      const c = data.counts;
      check(data.success && !c.failed && !c.cancelled && c.tests === result.total + loaded
        && c.passed === result.passed + loaded && c.skipped + c.todo === result.skipped);
      summary = true;
    } else {
      check(type === 'test:pass' && data.name && data.file);
      if (data.details.type === 'suite') continue;
      if (data.line === 1 && data.column === 1 && (data.name === data.file || data.file.endsWith(`/${data.name}`))) {
        loaded++;
        continue;
      }
      result.total++;
      if (data.skip || data.todo) result.skipped++;
      else result.passed++;
    }
  }
  check(summary);
  return result;
}

function jest(output: string) {
  const report = z.object({
    success: z.literal(true), numTotalTests: count, numPassedTests: count, numFailedTests: z.literal(0),
    numFailedTestSuites: z.literal(0), numPendingTests: count, numTodoTests: count.default(0),
    testResults: z.array(z.object({ assertionResults: z.array(z.object({
      status: z.enum(['passed', 'pending', 'skipped', 'todo', 'disabled']),
    })) })),
  }).parse(JSON.parse(output));
  const tests = report.testResults.flatMap(suite => suite.assertionResults);
  check(tests.length === report.numTotalTests && tests.filter(t => t.status === 'passed').length === report.numPassedTests);
  return { total: tests.length, passed: report.numPassedTests, skipped: report.numPendingTests + report.numTodoTests, failed: 0 };
}

function stream(output: string, runner: 'cargo' | 'go') {
  const all = zero();
  const open = new Set<string>();
  let suites = 0, current = zero();
  for (const line of output.trim().split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (runner === 'cargo') {
      if (row.type === 'suite' && row.event === 'started') {
        check(!open.size);
        open.add('suite');
        current = { ...zero(), total: count.parse(row.test_count) };
      } else if (row.type === 'test') {
        check(open.has('suite') && row.name);
        if (row.event === 'started') open.add(`test:${row.name}`);
        else {
          check(open.delete(`test:${row.name}`));
          if (row.event === 'ok') current.passed++;
          else if (row.event === 'ignored') current.skipped++;
          else throw new Error(`Test ${row.name}: ${row.event}`);
        }
      } else {
        check(row.type === 'suite' && row.event === 'ok' && row.failed === 0 && open.delete('suite') && !open.size
          && current.passed === row.passed && current.skipped === row.ignored && current.total === row.passed + row.ignored);
        all.total += current.total;
        all.passed += current.passed;
        all.skipped += current.skipped;
        suites++;
      }
    } else {
      const { Action, Test, Package } = row;
      check(Package && Action !== 'fail' && Action !== 'build-fail');
      const key = Test ? `${Package}:${Test}` : Package;
      if (Action === 'start' || Action === 'run') {
        check(!open.has(key) && (!Test || open.has(Package)));
        open.add(key);
      } else if (Action === 'pass' || Action === 'skip') {
        check(open.delete(key));
        if (!Test) suites++;
        else {
          all.total++;
          if (Action === 'pass') all.passed++;
          else all.skipped++;
        }
      } else check(['output', 'pause', 'cont', 'bench'].includes(Action));
    }
  }
  check(suites && !open.size);
  return all;
}

function xml(text: string, trx: boolean) {
  const result = zero();
  const parser = new SaxesParser({ xmlns: false });
  let expected: number | undefined, inTest = false;
  parser.on('opentag', ({ name, attributes: a }) => {
    if (trx) {
      if (name === 'Counters') {
        expected = Number(a.total);
        check(Number(a.failed) === 0 && Number(a.passed) === result.passed);
      } else if (name === 'UnitTestResult') {
        check(a.outcome === 'Passed' || a.outcome === 'NotExecuted');
        result.total++;
        if (a.outcome === 'NotExecuted') result.skipped++;
        else result.passed++;
      }
    } else {
      check(name !== 'error' && name !== 'failure');
      if (name === 'testsuite' || name === 'testsuites') {
        check(!Number(a.failures) && !Number(a.errors));
        if (name === 'testsuite') expected = (expected ?? 0) + count.parse(Number(a.tests));
      } else if (name === 'testcase') {
        check(a.name && !inTest);
        inTest = true;
        result.total++;
        result.passed++;
      } else if (name === 'skipped') {
        check(inTest);
        result.passed--;
        result.skipped++;
      }
    }
  });
  parser.on('closetag', tag => { if (tag.name === 'testcase') inTest = false; });
  parser.write(text).close();
  check(expected === result.total);
  return result;
}

function adapt(command: string, runner: string) {
  if (/[;&|`$<>\n]/.test(command)) return command;
  const prefix = command.trim().replace(/^npx\s+/, '');
  if (runner === 'node' && /^node\s+.*--test\b/.test(prefix) && !command.includes('--test-reporter')) {
    return command.replace(/--test(?=\s|$)/, '--test --test-reporter="$AAMF_NODE_REPORTER"');
  }
  if (runner === 'go' && /^go test\b/.test(prefix) && !command.includes('-json')) return command.replace('go test', 'go test -json');
  if ((runner === 'vitest' && /^vitest\b/.test(prefix)) || (runner === 'jest' && /^jest\b/.test(prefix))) {
    const report = runner === 'vitest' ? '--reporter=json' : '--json';
    const output = command.includes('--outputFile') ? '' : ' --outputFile="$AAMF_TEST_REPORT_DIR/tests.json"';
    return command + (command.includes(report) ? '' : ` ${report}`) + output;
  }
  if (runner === 'pytest' && /^(?:python3? -m )?pytest\b/.test(prefix)) return `${command} --junitxml="$AAMF_TEST_REPORT_DIR/tests.xml"`;
  if (runner === 'dotnet' && /^dotnet test\b/.test(prefix)) return `${command} --logger trx --results-directory "$AAMF_TEST_REPORT_DIR"`;
  if (runner === 'junit' && /^ctest\b/.test(prefix)) return `${command} --output-junit "$AAMF_TEST_REPORT_DIR/tests.xml"`;
  return command;
}

export async function tests(job: Job, spec: Spec, command: string, runner: string | undefined,
  vars: Record<string, string>, scope: string) {
  check(runner, 'A structured testRunner is required');
  const reports = join(job.root, 'reports');
  await mkdir(reports);
  const reporterPath = join(job.root, 'reporter.mjs');
  if (runner === 'node') await writeFile(reporterPath, reporter);
  const { stdout, exitCode } = await job.run(adapt(command, runner), { ...vars, AAMF_NODE_REPORTER: reporterPath },
    { reports, alternateExit: runner === 'pytest' ? 5 : undefined });
  let result: Totals;
  switch (runner) {
    case 'node': result = node(stdout); break;
    case 'vitest':
    case 'jest': {
      const paths = (await files(reports)).filter(path => path.endsWith('.json'));
      check(paths.length <= 1);
      result = totals.parse(jest(paths.length ? await readFile(join(reports, paths[0]), 'utf8') : stdout));
      break;
    }
    case 'cargo':
    case 'go': result = stream(stdout, runner); break;
    case 'json': result = totals.parse(JSON.parse(stdout)); break;
    case 'junit':
    case 'pytest':
    case 'dotnet': {
      const ext = runner === 'dotnet' ? '.trx' : '.xml';
      const paths = (await files(reports)).filter(path => path.endsWith(ext)).map(path => join(reports, path));
      if (runner === 'junit' && /^mvn\b/.test(command)) {
        for (const path of await files(job.cwd)) {
          if (path.includes('target/surefire-reports/') && basename(path).startsWith('TEST-') && path.endsWith('.xml')
            && !job.paths.includes(path)) paths.push(join(job.cwd, path));
        }
      }
      check(paths.length, `Missing ${ext} test report in ${relative(job.root, reports)}`);
      result = zero();
      for (const path of paths) {
        const suite = xml(await readFile(path, 'utf8'), runner === 'dotnet');
        result.total += suite.total;
        result.passed += suite.passed;
        result.skipped += suite.skipped;
      }
      break;
    }
    default: throw new Error(`Unsupported test runner: ${runner}`);
  }
  totals.parse(result);
  check(result.total === result.passed + result.skipped);
  check(exitCode === 0 || !result.total);
  const summary = `${runner}: ${result.passed} passed, ${result.skipped} skipped`;
  if (result.passed) return summary;
  const waiver = spec.policy.waivers.find(item => item.scope === `zero-tests:${scope}`);
  check(!result.total && waiver, `No tests passed (${summary})`);
  return `${summary}; waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
}
