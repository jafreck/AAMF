import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { preservesPosixMode, toPosixPath } from '../../../platform.ts';
import { files } from '../../../verification/tree.ts';
import type { TestReportCounts, TestReporter, ToolJob } from '../../contract.ts';
import { assertReport, NonAssertionFailure } from '../../reporters.ts';
import { attributeFromReport, count, envReference, nonEmpty } from '../shared.ts';

const nodeReporterSource = `export default async function* report(events) {
  for await (const { type, data } of events) {
    if (type === 'test:stderr' || type === 'test:stdout') process.stderr.write(data.message);
    if (['test:pass', 'test:fail', 'test:summary'].includes(type)) yield JSON.stringify({type, data}) + '\\n';
  }
}`;

const nodeTest = z.object({
  name: nonEmpty,
  file: nonEmpty,
  line: count.optional(),
  column: count.optional(),
  skip: z.union([z.boolean(), z.string()]).optional(),
  todo: z.union([z.boolean(), z.string()]).optional(),
  details: z.object({
    type: z.enum(['suite', 'test']),
    error: z.object({ failureType: z.string().optional(), cause: z.unknown().optional() }).optional(),
  }),
});
const nodeSummary = z.object({
  success: z.boolean(),
  file: z.string().optional(),
  counts: z.object({ tests: count, passed: count, failed: count, skipped: count, todo: count, cancelled: count }),
});
const nodeEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('test:summary'), data: nodeSummary }),
  z.object({ type: z.enum(['test:pass', 'test:fail']), data: nodeTest }),
]);
const assertionError = z.object({ failureType: z.literal('testCodeFailure'), cause: z.object({ code: z.literal('ERR_ASSERTION') }) });

function nodePass({ line, column, name, file, skip, todo }: z.infer<typeof nodeTest>) {
  const normalized = toPosixPath(file);
  if (line === 1 && column === 1 && (normalized === name || normalized.endsWith(`/${name}`))) return 'loaded';
  if (skip) return 'skipped';
  return todo ? 'todo' : 'passed';
}

function nodeOutcome({ type, data }: z.infer<typeof nodeEvent>) {
  if (type === 'test:summary') return data.file ? 'file' : 'summary';
  const { error, type: category } = data.details;
  if (type === 'test:pass') return category === 'suite' ? 'suite' : nodePass(data);
  assertReport(error);
  if (category === 'suite' && error.failureType === 'subtestsFailed') return 'suite';
  if (category === 'test' && assertionError.safeParse(error).success) return 'failed';
  throw new NonAssertionFailure('Node reported a non-assertion failure');
}

function parseNodeReport(output: string, job: ToolJob): TestReportCounts {
  const events = output.trim().split('\n').map(line => nodeEvent.parse(JSON.parse(line)));
  const last = events.pop();
  assertReport(last?.type === 'test:summary' && !last.data.file);
  const groups = Map.groupBy(events, nodeOutcome);
  assertReport(!groups.has('summary'));
  const identities = (outcome: 'passed' | 'failed' | 'skipped' | 'todo') => (groups.get(outcome) ?? []).map(({ data }) => {
    assertReport('name' in data);
    return { path: toPosixPath(relative(job.cwd, data.file)), name: data.name };
  });
  const failedTests = identities('failed');
  const passedTests = identities('passed');
  const size = (outcome: ReturnType<typeof nodeOutcome>) => groups.get(outcome)?.length ?? 0;
  const passed = passedTests.length;
  const skipped = size('skipped');
  const todo = size('todo');
  const loaded = size('loaded');
  const { counts, success } = last.data;
  const total = passed + skipped + todo + failedTests.length;
  assertReport(success === !failedTests.length && counts.cancelled === 0 && counts.failed === failedTests.length &&
    counts.tests === total + loaded && counts.passed === passed + loaded && counts.skipped === skipped && counts.todo === todo);
  return {
    total,
    passed,
    skipped: skipped + todo,
    failed: failedTests.length,
    failedTests,
    passedTests,
    skippedTests: identities('skipped').concat(identities('todo')),
  };
}

function parseJestReport(output: string): TestReportCounts {
  const report = z.object({
    success: z.literal(true),
    numTotalTests: count,
    numPassedTests: count,
    numFailedTests: z.literal(0),
    numFailedTestSuites: z.literal(0),
    numPendingTests: count,
    numTodoTests: count.default(0),
    testResults: z.array(z.object({
      status: z.enum(['passed', 'pending', 'skipped', 'disabled']).optional(),
      assertionResults: z.array(z.object({
        status: z.enum(['passed', 'pending', 'skipped', 'todo', 'disabled']),
      })),
    })),
  }).parse(JSON.parse(output));
  const tests = report.testResults.flatMap(suite => suite.assertionResults);
  assertReport(tests.length === report.numTotalTests && tests.filter(t => t.status === 'passed').length === report.numPassedTests
    && tests.filter(t => t.status === 'todo').length === report.numTodoTests
    && report.numTotalTests === report.numPassedTests + report.numPendingTests + report.numTodoTests);
  return { total: tests.length, passed: report.numPassedTests, skipped: report.numPendingTests + report.numTodoTests, failed: 0 };
}

export const nodeReporter: TestReporter = {
  id: 'node',
  async setup(reportsDir) {
    const reporterPath = `${reportsDir}.mjs`;
    await writeFile(reporterPath, nodeReporterSource);
    return { AAMF_NODE_REPORTER: preservesPosixMode() ? reporterPath : pathToFileURL(reporterPath).href };
  },
  prepareCommand(command) {
    if (/[;&|`$<>\n]/.test(command)) return command;
    const prefix = command.trim().replace(/^npx\s+/, '');
    if (/^node\s+.*--test\b/.test(prefix) && !command.includes('--test-reporter')) {
      const isolation = preservesPosixMode() || command.includes('--test-isolation') ? '' : ' --test-isolation=none';
      return command.replace(/--test(?=\s|$)/, `--test${isolation} --test-reporter="${envReference('AAMF_NODE_REPORTER')}"`);
    }
    return command;
  },
  async parse(job, stdout) {
    return parseNodeReport(stdout, job);
  },
  attributeFailure(job, stdout) {
    try {
      return attributeFromReport(job, parseNodeReport(stdout, job));
    } catch (error) {
      return attributeFromReport(job, undefined, error);
    }
  },
};

function createJestLikeReporter(id: 'vitest' | 'jest'): TestReporter {
  const flag = id === 'vitest' ? '--reporter=json' : '--json';
  const pattern = id === 'vitest' ? /^vitest\b/ : /^jest\b/;
  return {
    id,
    prepareCommand(command) {
      if (/[;&|`$<>\n]/.test(command)) return command;
      const prefix = command.trim().replace(/^npx\s+/, '');
      if (!pattern.test(prefix)) return command;
      const output = command.includes('--outputFile') ? '' : ` --outputFile="${envReference('AAMF_TEST_REPORT_DIR')}/tests.json"`;
      return command + (command.includes(flag) ? '' : ` ${flag}`) + output;
    },
    async parse(_job, stdout, _stderr, reportsDir) {
      const paths = (await files(reportsDir)).filter(file => file.endsWith('.json'));
      assertReport(paths.length <= 1);
      return parseJestReport(paths.length ? await readFile(join(reportsDir, paths[0]), 'utf8') : stdout);
    },
  };
}

export const vitestReporter = createJestLikeReporter('vitest');
export const jestReporter = createJestLikeReporter('jest');
