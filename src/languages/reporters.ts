import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { SaxesParser } from 'saxes';
import { z } from 'zod';
import type { Spec } from '../configuration.ts';
import { testIdentity, type Attribution, type TestIdentity } from '../contracts.ts';
import { files } from '../verification/tree.ts';
import type { ToolJob as Job } from './model.ts';

const count = z.int().nonnegative();
const totals = z.strictObject({ total: count, passed: count, skipped: count, failed: z.literal(0) });
type Totals = z.infer<typeof totals>;
const zero = (): Totals => ({ total: 0, passed: 0, skipped: 0, failed: 0 });

class InvalidReport extends Error {}
class NonAssertionFailure extends Error {}
function check(condition: unknown, message = 'Incomplete or inconsistent test evidence'): asserts condition {
  if (!condition) throw new InvalidReport(message);
}

// A loaded test file without test() calls also emits a Node "pass". Do not count that synthetic event.
const reporter = `export default async function* report(events) {
  for await (const { type, data } of events) {
    if (type === 'test:stderr' || type === 'test:stdout') process.stderr.write(data.message);
    if (['test:pass', 'test:fail', 'test:summary'].includes(type)) yield JSON.stringify({type, data}) + '\\n';
  }
}`;

const nodeTest = z.object({
  name: z.string().min(1), file: z.string().min(1), line: count.optional(), column: count.optional(),
  skip: z.union([z.boolean(), z.string()]).optional(), todo: z.union([z.boolean(), z.string()]).optional(),
  details: z.object({
    type: z.enum(['suite', 'test']),
    error: z.object({ failureType: z.string(), cause: z.unknown().optional() }).optional(),
  }),
});
const nodeSummary = z.object({
  success: z.boolean(), file: z.string().optional(),
  counts: z.object({ tests: count, passed: count, failed: count, skipped: count, todo: count, cancelled: count }),
});
const nodeEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('test:summary'), data: nodeSummary }),
  z.object({ type: z.enum(['test:pass', 'test:fail']), data: nodeTest }),
]);

function nodePass({ line, column, name, file, skip, todo }: z.infer<typeof nodeTest>) {
  if (line === 1 && column === 1 && (file === name || file.endsWith(`/${name}`))) return 'loaded';
  if (skip) return 'skipped';
  return todo ? 'todo' : 'passed';
}

const assertionError = z.object({ failureType: z.literal('testCodeFailure'), cause: z.object({ code: z.literal('ERR_ASSERTION') }) });

function nodeOutcome({ type, data }: z.infer<typeof nodeEvent>) {
  if (type === 'test:summary') return data.file ? 'file' : 'summary';
  const { error, type: category } = data.details;
  if (type === 'test:pass') return category === 'suite' ? 'suite' : nodePass(data);
  check(error);
  if (category === 'suite' && error.failureType === 'subtestsFailed') return 'suite';
  if (category === 'test' && assertionError.safeParse(error).success) return 'failed';
  throw new NonAssertionFailure('Node reported a non-assertion failure');
}

function nodeReport(output: string, { cwd }: Job) {
  const events = output.trim().split('\n').map(line => nodeEvent.parse(JSON.parse(line)));
  const last = events.pop();
  check(last?.type === 'test:summary' && !last.data.file);
  const groups = Map.groupBy(events, nodeOutcome);
  check(!groups.has('summary'));
  const identities = (outcome: 'passed' | 'failed' | 'skipped' | 'todo') => (groups.get(outcome) ?? []).map(({ data }) => {
    check('name' in data);
    return { path: relative(cwd, data.file), name: data.name };
  });
  const failedTests = identities('failed'), passedTests = identities('passed');
  const size = (outcome: ReturnType<typeof nodeOutcome>) => groups.get(outcome)?.length ?? 0;
  const passed = passedTests.length, skipped = size('skipped'), todo = size('todo'), loaded = size('loaded');
  const { counts, success } = last.data;
  const total = passed + skipped + todo + failedTests.length;
  check(success === !failedTests.length && counts.cancelled === 0 && counts.failed === failedTests.length &&
    counts.tests === total + loaded && counts.passed === passed + loaded && counts.skipped === skipped && counts.todo === todo);
  return { total, passed, skipped: skipped + todo, failed: failedTests.length, failedTests, passedTests,
    skippedTests: identities('skipped').concat(identities('todo')) };
}

const assertionReport = totals.extend({
  failed: count, failedTests: z.array(testIdentity).optional(), passedTests: z.array(testIdentity).optional(),
});
type TestReport = z.infer<typeof assertionReport> & { skippedTests?: TestIdentity[] };
type Reporter = (output: string, job: Job) => TestReport;

function jsonReport(output: string, { paths }: Job) {
  const report = assertionReport.parse(JSON.parse(output));
  if (report.passedTests) {
    check(report.passedTests.length === report.passed, 'Incomplete passedTests: expected one identity per passing test');
    check(report.passedTests.every(test => paths.includes(test.path)), 'Invalid path in passedTests');
  }
  return report;
}

const assertionReporters = new Map<string, Reporter>([['node', nodeReport], ['json', jsonReport]]);

function duplicateTest({ failedTests = [], passedTests = [], skippedTests = [] }: TestReport) {
  const seen = new Set<string>();
  for (const test of [...failedTests, ...passedTests, ...skippedTests]) {
    const key = JSON.stringify([test.path, test.name]);
    if (seen.has(key)) return test;
    seen.add(key);
  }
}

function attributeFailure(job: Job, report: Reporter | undefined, stdout: string): Attribution {
  if (!report) return { kind: 'unattributable', reason: 'no-identities' };
  try {
    const result = report(stdout, job);
    const { total, passed, skipped, failed, failedTests } = result;
    check(failed && total === passed + skipped + failed);
    if (!failedTests?.length) return { kind: 'unattributable', reason: 'no-identities' };
    check(failedTests.length === failed);
    check(failedTests.every(test => job.paths.includes(test.path)));
    const duplicate = duplicateTest(result);
    if (duplicate) return { kind: 'unattributable', reason: 'duplicate-name', test: duplicate };
    return { kind: 'attributed', tests: failedTests };
  } catch (error) {
    if (error instanceof NonAssertionFailure) return { kind: 'unattributable', reason: 'non-assertion' };
    if (error instanceof SyntaxError || error instanceof InvalidReport || error instanceof z.ZodError) {
      return { kind: 'unattributable', reason: 'invalid-report' };
    }
    throw error;
  }
}

function jest(output: string) {
  const report = z.object({
    success: z.literal(true), numTotalTests: count, numPassedTests: count, numFailedTests: z.literal(0),
    numFailedTestSuites: z.literal(0), numPendingTests: count, numTodoTests: count.default(0),
    testResults: z.array(z.object({ status: z.enum(['passed', 'pending', 'skipped', 'disabled']).optional(),
      assertionResults: z.array(z.object({
      status: z.enum(['passed', 'pending', 'skipped', 'todo', 'disabled']),
    })) })),
  }).parse(JSON.parse(output));
  const tests = report.testResults.flatMap(suite => suite.assertionResults);
  check(tests.length === report.numTotalTests && tests.filter(t => t.status === 'passed').length === report.numPassedTests
    && tests.filter(t => t.status === 'todo').length === report.numTodoTests
    && report.numTotalTests === report.numPassedTests + report.numPendingTests + report.numTodoTests);
  return { total: tests.length, passed: report.numPassedTests, skipped: report.numPendingTests + report.numTodoTests, failed: 0 };
}

function stream(output: string, runner: 'cargo' | 'go') {
  const all = zero();
  const open = new Set<string>();
  const finished = new Set<string>();
  const passing = new Set<string>();
  let suites = 0, current = zero();
  for (const line of output.trim().split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (runner === 'cargo') {
      if (row.type === 'suite' && row.event === 'started') {
        check(!open.size);
        open.add('suite');
        finished.clear();
        current = { ...zero(), total: count.parse(row.test_count) };
      } else if (row.type === 'test') {
        check(open.has('suite') && typeof row.name === 'string' && row.name && !finished.has(row.name));
        if (row.event === 'started') {
          check(!open.has(`test:${row.name}`));
          open.add(`test:${row.name}`);
        }
        else {
          check(open.delete(`test:${row.name}`));
          finished.add(row.name);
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
      check(typeof Package === 'string' && Package && (Test === undefined || (typeof Test === 'string' && Test)));
      const key = Test ? `${Package}:${Test}` : Package;
      if (Action === 'start' || Action === 'run') {
        check(!open.has(key) && !finished.has(key) && (Test ? Action === 'run' && open.has(Package) : Action === 'start'));
        open.add(key);
      } else if (Action === 'pass' || Action === 'skip') {
        check(open.has(Package) && open.delete(key));
        finished.add(key);
        if (!Test) {
          check(Action !== 'skip' || !passing.has(Package));
          suites++;
        }
        else {
          all.total++;
          if (Action === 'pass') {
            passing.add(Package);
            all.passed++;
          }
          else all.skipped++;
        }
      } else check(open.has(Package) && ['output', 'pause', 'cont', 'bench'].includes(Action));
    }
  }
  check(suites && !open.size);
  return all;
}

function xml(text: string, trx: boolean) {
  const result = zero();
  const parser = new SaxesParser({ xmlns: false });
  const suites: { start: Totals; counts: Record<string, string> }[] = [];
  const ids = new Set<string>();
  const number = (value: string) => {
    check(/^\d+$/.test(value));
    return count.parse(Number(value));
  };
  let expected: Record<string, string> | undefined;
  let root = '', inTest = false, skipped = false, completed = 0;
  parser.on('doctype', () => { throw new Error('Unsupported test report doctype'); });
  parser.on('opentag', ({ name, attributes: a }) => {
    if (!root) {
      check(trx ? name === 'TestRun' : ['testsuite', 'testsuites'].includes(name));
      root = name;
    }
    if (trx) {
      if (name === 'Counters') {
        check(!expected);
        expected = a;
      } else if (name === 'ResultSummary') {
        check(!a.outcome || ['Completed', 'Passed', 'NotExecuted'].includes(a.outcome));
      } else if (name === 'UnitTestResult') {
        check(a.outcome === 'Passed' || a.outcome === 'NotExecuted');
        if (a.executionId) {
          check(!ids.has(a.executionId));
          ids.add(a.executionId);
        }
        result.total++;
        if (a.outcome === 'NotExecuted') result.skipped++;
        else result.passed++;
      }
    } else {
      check(name !== 'error' && name !== 'failure');
      if (name === 'testsuite' || name === 'testsuites') {
        check(!inTest && number(a.failures ?? '0') === 0 && number(a.errors ?? '0') === 0);
        suites.push({ start: { ...result }, counts: a });
      } else if (name === 'testcase') {
        check(a.name && !inTest && suites.length);
        inTest = true;
        skipped = false;
        result.total++;
        result.passed++;
      } else if (name === 'skipped') {
        check(inTest && !skipped);
        skipped = true;
        result.passed--;
        result.skipped++;
      }
    }
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'testcase') inTest = false;
    if (!trx && (name === 'testsuite' || name === 'testsuites')) {
      const { start, counts } = suites.pop()!;
      if (name === 'testsuite' || counts.tests !== undefined) {
        check(number(counts.tests) === result.total - start.total);
        completed++;
      }
      if (counts.skipped !== undefined) check(number(counts.skipped) === result.skipped - start.skipped);
    }
  });
  parser.write(text).close();
  if (trx) {
    check(expected && number(expected.total) === result.total && number(expected.passed) === result.passed
      && number(expected.failed) === 0);
    for (const key of ['error', 'timeout', 'aborted', 'notRunnable', 'disconnected', 'inconclusive']) {
      if (expected[key] !== undefined) check(number(expected[key]) === 0);
    }
    if (expected.notExecuted !== undefined) check(number(expected.notExecuted) === result.skipped);
    if (expected.executed !== undefined) check(number(expected.executed) === result.passed);
  } else check(completed > 0);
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
  if (runner === 'pytest' && /^(?:python3? -m )?pytest\b/.test(prefix) && !/--junit-?xml\b/.test(command)) {
    return `${command} --junitxml="$AAMF_TEST_REPORT_DIR/tests.xml"`;
  }
  if (runner === 'dotnet' && /^dotnet test\b/.test(prefix)) {
    const logger = /(?:--logger|-l)\b/.test(command) ? '' : ' --logger trx';
    const directory = command.includes('--results-directory') ? '' : ' --results-directory "$AAMF_TEST_REPORT_DIR"';
    return command + logger + directory;
  }
  if (runner === 'junit' && /^ctest\b/.test(prefix)) return `${command} --output-junit "$AAMF_TEST_REPORT_DIR/tests.xml"`;
  return command;
}

async function suiteTotals(job: Job, runner: string, stdout: string, { reports, prior }: { reports: string; prior?: Set<string> }) {
  switch (runner) {
    case 'vitest':
    case 'jest': {
      const paths = (await files(reports)).filter(path => path.endsWith('.json'));
      check(paths.length <= 1);
      return totals.parse(jest(paths.length ? await readFile(join(reports, paths[0]), 'utf8') : stdout));
    }
    case 'cargo':
    case 'go': return stream(stdout, runner);
    case 'junit':
    case 'pytest':
    case 'dotnet': return xmlTotals(job, runner === 'dotnet', reports, prior);
    default: throw new Error(`Unsupported test runner: ${runner}`);
  }
}

async function xmlTotals(job: Job, dotnet: boolean, reports: string, prior?: Set<string>) {
  const ext = dotnet ? '.trx' : '.xml';
  const paths = (await files(reports)).filter(path => path.endsWith(ext)).map(path => join(reports, path));
  if (prior) for (const path of await files(job.cwd)) {
    if (/(^|\/)target\/surefire-reports\/[^/]+\.xml$/.test(path) && basename(path).startsWith('TEST-') && !prior.has(path)) {
      paths.push(join(job.cwd, path));
    }
  }
  check(paths.length, `Missing ${ext} test report in ${relative(job.root, reports)}`);
  const result = zero();
  for (const path of paths) {
    const suite = xml(await readFile(path, 'utf8'), dotnet);
    result.total += suite.total;
    result.passed += suite.passed;
    result.skipped += suite.skipped;
  }
  return result;
}

function verifyReport(job: Job, report: TestReport,
  { exitCode, alternateExit }: { exitCode: number | null; alternateExit?: number }) {
  const { total, passed, skipped, failed } = report;
  if (exitCode !== 0) check(exitCode === alternateExit && !total);
  check(!report.failedTests?.length);
  totals.parse({ total, passed, skipped, failed });
  check(total === passed + skipped);
  if (!job.requiredTests?.length) return;
  check(report.passedTests, 'Missing passedTests: protected reproducers require passing test identities');
  const duplicate = duplicateTest(report);
  if (duplicate) throw new InvalidReport(`Duplicate test name ${duplicate.name} in ${duplicate.path}`);
  for (const required of job.requiredTests) {
    const found = report.passedTests.some(test => test.path === required.path && test.name === required.name);
    check(found && job.paths.includes(required.path), `Expected one passing reproducer: ${required.path} / ${required.name}`);
  }
}

function mavenReports(runner: string, command: string) {
  return runner === 'junit' && /^mvn\b/.test(command) && !/[;&|`$<>\n]/.test(command);
}

export async function tests(job: Job, spec: Spec, command: string, runner: string | undefined,
  vars: Record<string, string>, scope: string, onWaiver?: (id: string) => void) {
  check(runner, 'A structured testRunner is required');
  const reports = await mkdtemp(join(job.root, 'reports-'));
  const reporterPath = `${reports}.mjs`;
  if (runner === 'node') await writeFile(reporterPath, reporter);
  const prior = mavenReports(runner, command) ? new Set(await files(job.cwd)) : undefined;
  const report = assertionReporters.get(runner);
  const alternateExit = runner === 'pytest' ? 5 : undefined;
  const { stdout, exitCode } = await job.run(adapt(command, runner), { ...vars, AAMF_NODE_REPORTER: reporterPath },
    { reports, alternateExit, failedTests: stdout => attributeFailure(job, report, stdout) });
  const result = report ? report(stdout, job) : await suiteTotals(job, runner, stdout, { reports, prior });
  verifyReport(job, result, { exitCode, alternateExit });
  const summary = `${runner}: ${result.passed} passed, ${result.skipped} skipped`;
  if (result.passed) return summary;
  const waiver = spec.policy.waivers.find(item => item.scope === `zero-tests:${scope}`);
  check(!result.total && waiver, `No tests passed (${summary})`);
  onWaiver?.(waiver.id);
  return `${summary}; waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
}
