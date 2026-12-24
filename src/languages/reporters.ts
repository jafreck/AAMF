import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SaxesParser } from 'saxes';
import { z } from 'zod';
import type { Spec } from '../configuration.ts';
import { testIdentity, type Attribution, type TestIdentity } from '../contracts.ts';
import { preservesPosixMode, toPosixPath } from '../platform.ts';
import { files } from '../verification/tree.ts';
import type { ToolJob as Job } from './model.ts';

const count = z.int().nonnegative();
const totals = z.strictObject({ total: count, passed: count, skipped: count, failed: z.literal(0) });
type Counts = { total: number; passed: number; skipped: number; failed: number };
const zero = (): Counts => ({ total: 0, passed: 0, skipped: 0, failed: 0 });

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
    error: z.object({ failureType: z.string().optional(), cause: z.unknown().optional() }).optional(),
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
  const normalized = toPosixPath(file);
  if (line === 1 && column === 1 && (normalized === name || normalized.endsWith(`/${name}`))) return 'loaded';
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
    return { path: toPosixPath(relative(cwd, data.file)), name: data.name };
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
type Reporter = (output: string, job: Job, stderr?: string) => TestReport;

function jsonReport(output: string, { paths }: Job) {
  const report = assertionReport.parse(JSON.parse(output));
  if (report.passedTests) {
    check(report.passedTests.length === report.passed, 'Incomplete passedTests: expected one identity per passing test');
    check(report.passedTests.every(test => paths.includes(test.path)), 'Invalid path in passedTests');
  }
  return report;
}

const assertionReporters = new Map<string, Reporter>([['node', nodeReport], ['json', jsonReport]]);

const cargoArtifact = z.object({
  reason: z.literal('compiler-artifact'),
  target: z.object({
    name: z.string().min(1), kind: z.array(z.string()).default([]), src_path: z.string().min(1), doc: z.boolean().default(false),
  }),
  executable: z.string().nullable().optional(),
});
const cargoSuiteStart = z.object({ type: z.literal('suite'), event: z.literal('started'), test_count: count });
const cargoSuiteEnd = z.object({
  type: z.literal('suite'), event: z.enum(['ok', 'failed']), passed: count, failed: count, ignored: count,
});
const cargoTestEvent = z.object({
  type: z.literal('test'), event: z.enum(['started', 'ok', 'ignored', 'failed']), name: z.string().min(1),
  stdout: z.string().optional(),
});
type CargoArtifact = z.infer<typeof cargoArtifact>;
type CargoTarget = { kind: 'doc'; name: string } | { kind: 'binary'; target: string; executable: string };

function cargoTargets(stderr: string): CargoTarget[] {
  const targets: CargoTarget[] = [];
  for (const line of stderr.split('\n')) {
    const doc = /^\s*Doc-tests\s+(.+?)\s*$/.exec(line);
    if (doc) { targets.push({ kind: 'doc', name: doc[1] }); continue; }
    const running = /^\s*Running\s+(?:unittests\s+)?(.+?)\s+\(([^()]+)\)\s*$/.exec(line);
    if (running) targets.push({ kind: 'binary', target: running[1], executable: running[2] });
  }
  return targets;
}

function locatePath(job: Job, path: string): string | undefined {
  const direct = toPosixPath(relative(job.cwd, resolve(job.cwd, path)));
  if (job.paths.includes(direct)) return direct;
  const matches = job.paths.filter(candidate => direct.endsWith(`/${candidate}`) || candidate.endsWith(`/${direct}`));
  const longest = Math.max(0, ...matches.map(candidate => candidate.length));
  const best = matches.filter(candidate => candidate.length === longest);
  if (best.length === 1) return best[0];
  if (best.length > 1) return undefined;
  return direct && !direct.startsWith('../') && direct !== '..' ? direct : undefined;
}

function choosePath(job: Job, candidates: (string | undefined)[]) {
  const defined = candidates.filter((path): path is string => path !== undefined);
  return defined.find(path => job.paths.includes(path)) ?? defined[0];
}

function cargoArtifactFor(target: CargoTarget, artifacts: CargoArtifact[]) {
  if (target.kind === 'doc') {
    return artifacts.find(item => item.target.name === target.name && item.target.doc && item.target.kind.includes('lib'))
      ?? artifacts.find(item => item.target.name === target.name && item.target.doc);
  }
  const executable = basename(target.executable);
  return artifacts.find(item => item.executable && basename(item.executable) === executable);
}

function cargoDoctestPath(job: Job, name: string, artifact: CargoArtifact | undefined) {
  const extracted = /^(.*?) - .+ \(line \d+\)$/.exec(name)?.[1];
  if (!extracted) return undefined;
  const direct = locatePath(job, extracted);
  if (direct && job.paths.includes(direct)) return direct;
  if (artifact) {
    const local = locatePath(job, relative(job.cwd, resolve(dirname(artifact.target.src_path), extracted)));
    if (local && job.paths.includes(local)) return local;
  }
  return direct;
}

function cargoPanicPath(stdout: string | undefined) {
  if (!stdout) return undefined;
  return /panicked at (?:'.*?', )?(.+?):\d+(?::\d+)?/.exec(stdout)?.[1];
}

function cargoTestPath(job: Job, target: CargoTarget | undefined, artifact: CargoArtifact | undefined,
  event: z.infer<typeof cargoTestEvent>) {
  const candidates: (string | undefined)[] = [];
  if (target?.kind === 'doc') {
    const named = cargoDoctestPath(job, event.name, artifact);
    if (named) return named;
    if (artifact) candidates.push(locatePath(job, artifact.target.src_path));
  } else {
    if (artifact) candidates.push(locatePath(job, artifact.target.src_path));
    if (target) candidates.push(locatePath(job, target.target));
  }
  const panic = cargoPanicPath(event.stdout);
  if (panic) candidates.push(locatePath(job, panic));
  return choosePath(job, candidates);
}

function cargoIdentities(tests: { name: string; path?: string }[]): TestIdentity[] | undefined {
  return tests.every((test): test is TestIdentity => test.path !== undefined) ? tests : undefined;
}

function cargoReport(output: string, job: Job, stderr = ''): TestReport {
  const artifacts: CargoArtifact[] = [];
  const events: unknown[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line);
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      const record = row as Record<string, unknown>;
      if (record.type !== undefined) { events.push(row); continue; }
      if (record.reason === 'compiler-artifact') { artifacts.push(cargoArtifact.parse(row)); continue; }
      if (typeof record.reason === 'string') continue;
    }
    throw new InvalidReport('Unrecognized cargo test output');
  }
  const targets = cargoTargets(stderr);
  const all = zero();
  const lists: Record<'passed' | 'failed' | 'skipped', { name: string; path?: string }[]> = {
    passed: [], failed: [], skipped: [],
  };
  const open = new Set<string>();
  const finished = new Set<string>();
  let suites = 0, suite = 0, openSuite = false;
  let current = zero();
  let target: CargoTarget | undefined;
  let artifact: CargoArtifact | undefined;
  for (const value of events) {
    const row = value as { type?: unknown };
    if (row.type === 'suite') {
      if ((value as { event?: unknown }).event === 'started') {
        const { test_count } = cargoSuiteStart.parse(value);
        check(!openSuite && !open.size, 'Nested cargo test suite');
        openSuite = true;
        finished.clear();
        current = { ...zero(), total: test_count };
        target = targets[suite];
        artifact = target && cargoArtifactFor(target, artifacts);
        suite++;
      } else {
        const end = cargoSuiteEnd.parse(value);
        check(openSuite && !open.size && current.passed === end.passed && current.skipped === end.ignored
          && current.failed === end.failed && current.total === end.passed + end.ignored + end.failed
          && (end.event === 'ok') === (end.failed === 0), 'Incomplete or inconsistent cargo suite evidence');
        openSuite = false;
        all.total += current.total;
        all.passed += current.passed;
        all.skipped += current.skipped;
        all.failed += current.failed;
        suites++;
      }
    } else if (row.type === 'test') {
      const event = cargoTestEvent.parse(value);
      check(openSuite && !finished.has(event.name), 'Cargo test event outside its suite');
      if (event.event === 'started') {
        check(!open.has(event.name), 'Duplicate cargo test start');
        open.add(event.name);
      } else {
        check(open.delete(event.name), 'Cargo test event without start');
        finished.add(event.name);
        const identity = { name: event.name, path: cargoTestPath(job, target, artifact, event) };
        if (event.event === 'ok') { current.passed++; lists.passed.push(identity); }
        else if (event.event === 'ignored') { current.skipped++; lists.skipped.push(identity); }
        else { current.failed++; lists.failed.push(identity); }
      }
    } else {
      throw new InvalidReport('Unknown cargo test event');
    }
  }
  check(suites > 0 && !openSuite && !open.size, 'Incomplete cargo test suite');
  if (targets.length) check(targets.length === suites, 'Cargo suite evidence does not match cargo targets');
  return {
    ...all,
    failedTests: cargoIdentities(lists.failed),
    passedTests: cargoIdentities(lists.passed),
    skippedTests: cargoIdentities(lists.skipped),
  };
}

function duplicateTest({ failedTests = [], passedTests = [], skippedTests = [] }: TestReport) {
  const seen = new Set<string>();
  for (const test of [...failedTests, ...passedTests, ...skippedTests]) {
    const key = JSON.stringify([test.path, test.name]);
    if (seen.has(key)) return test;
    seen.add(key);
  }
}

function attributeFailure(job: Job, report: Reporter | undefined, stdout: string, stderr = ''): Attribution {
  if (!report) return { kind: 'unattributable', reason: 'no-identities' };
  try {
    const result = report(stdout, job, stderr);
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

function stream(output: string) {
  const all = zero();
  const open = new Set<string>();
  const finished = new Set<string>();
  const passing = new Set<string>();
  let suites = 0;
  for (const line of output.trim().split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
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
  check(suites && !open.size);
  return all;
}

function xml(text: string, trx: boolean) {
  const result = zero();
  const parser = new SaxesParser({ xmlns: false });
  const suites: { start: Counts; counts: Record<string, string> }[] = [];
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

function envReference(name: string) {
  return preservesPosixMode() ? `$${name}` : `%${name}%`;
}

function adapt(command: string, runner: string) {
  if (/[;&|`$<>\n]/.test(command)) return command;
  const prefix = command.trim().replace(/^npx\s+/, '');
  const reporterVar = envReference('AAMF_NODE_REPORTER');
  const reportDirVar = envReference('AAMF_TEST_REPORT_DIR');
  if (runner === 'node' && /^node\s+.*--test\b/.test(prefix) && !command.includes('--test-reporter')) {
    const isolation = preservesPosixMode() || command.includes('--test-isolation') ? '' : ' --test-isolation=none';
    return command.replace(/--test(?=\s|$)/, `--test${isolation} --test-reporter="${reporterVar}"`);
  }
  if (runner === 'go' && /^go test\b/.test(prefix) && !command.includes('-json')) return command.replace('go test', 'go test -json');
  if (runner === 'cargo' && /^cargo(?:\s+\+\S+)?\s+test\b/.test(prefix)) {
    const at = command.search(/\s--(?:\s|$)/);
    const head = at === -1 ? command : command.slice(0, at);
    const tail = at === -1 ? '' : command.slice(at);
    if (!/--message-format\b/.test(head)) return `${head} --message-format=json${tail}`;
  }
  if ((runner === 'vitest' && /^vitest\b/.test(prefix)) || (runner === 'jest' && /^jest\b/.test(prefix))) {
    const report = runner === 'vitest' ? '--reporter=json' : '--json';
    const output = command.includes('--outputFile') ? '' : ` --outputFile="${reportDirVar}/tests.json"`;
    return command + (command.includes(report) ? '' : ` ${report}`) + output;
  }
  if (runner === 'pytest' && /^(?:(?:python3?|py -3) -m )?pytest\b/.test(prefix) && !/--junit-?xml\b/.test(command)) {
    return `${command} --junitxml="${reportDirVar}/tests.xml"`;
  }
  if (runner === 'dotnet' && /^dotnet test\b/.test(prefix)) {
    const logger = /(?:--logger|-l)\b/.test(command) ? '' : ' --logger trx';
    const directory = command.includes('--results-directory') ? '' : ` --results-directory "${reportDirVar}"`;
    return command + logger + directory;
  }
  if (runner === 'junit' && /^ctest\b/.test(prefix)) return `${command} --output-junit "${reportDirVar}/tests.xml"`;
  return command;
}

async function suiteTotals(job: Job, runner: string, stdout: string,
  { reports, prior, stderr = '' }: { reports: string; prior?: Set<string>; stderr?: string }) {
  switch (runner) {
    case 'vitest':
    case 'jest': {
      const paths = (await files(reports)).filter(path => path.endsWith('.json'));
      check(paths.length <= 1);
      return totals.parse(jest(paths.length ? await readFile(join(reports, paths[0]), 'utf8') : stdout));
    }
    case 'cargo': return cargoReport(stdout, job, stderr);
    case 'go': return stream(stdout);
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
  const attributeReport = report ?? (runner === 'cargo' ? cargoReport : undefined);
  const alternateExit = runner === 'pytest' ? 5 : undefined;
  const reporterArg = preservesPosixMode() ? reporterPath : pathToFileURL(reporterPath).href;
  const { stdout, stderr = '', exitCode } = await job.run(adapt(command, runner), { ...vars, AAMF_NODE_REPORTER: reporterArg },
    { reports, alternateExit, failedTests: (out, err) => attributeFailure(job, attributeReport, out, err) });
  const result = report ? report(stdout, job) : await suiteTotals(job, runner, stdout, { reports, prior, stderr });
  verifyReport(job, result, { exitCode, alternateExit });
  const summary = `${runner}: ${result.passed} passed, ${result.skipped} skipped`;
  if (result.passed) return summary;
  const waiver = spec.policy.waivers.find(item => item.scope === `zero-tests:${scope}`);
  check(!result.total && waiver, `No tests passed (${summary})`);
  onWaiver?.(waiver.id);
  return `${summary}; waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
}
