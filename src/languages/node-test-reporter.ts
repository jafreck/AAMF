import type { LanguageTestOutput } from './types.js';

const MARKER = 'AAMF_NODE_TESTS_V1 ';
export const TEST_EXECUTION_ENV = 'AAMF_TEST_EXECUTION_ID';
export const NODE_TEST_REPORTER_PATH = 'aamf-node-test-reporter.mjs';

// Node's aggregate includes file-load results; only file-scoped summaries describe real test cases.
export const NODE_TEST_REPORTER = `import { randomUUID } from "node:crypto";
import { tap } from "node:test/reporters";

export default async function* report(source) {
  const executionId = process.env.${TEST_EXECUTION_ENV};
  const totals = { tests: 0, passed: 0, failed: 0, skipped: 0 };
  async function* countTestFiles() {
    for await (const event of source) {
      if (event.type === "test:summary" && event.data.file) {
        const { tests, passed, failed, cancelled, skipped, todo } = event.data.counts;
        totals.tests += tests;
        totals.passed += passed;
        totals.failed += failed + cancelled;
        totals.skipped += skipped + todo;
      }
      yield event;
    }
  }
  yield* tap(countTestFiles());
  if (executionId) {
    yield ${JSON.stringify(MARKER)} + JSON.stringify({ executionId, reportId: randomUUID(), ...totals }) + "\\n";
  }
}
`;

export const nodeTestOutput: LanguageTestOutput = {
  id: 'node',
  reportInstructions: `Run Node with the scaffolded ${NODE_TEST_REPORTER_PATH} reporter and preserve its stdout.`,
  parseReport([stdout], executionId) {
    let testsDiscovered = 0, testsPassed = 0, testsFailed = 0, testsSkipped = 0;
    const seen = new Set<string>();
    for (const line of stdout?.split(/\r?\n/) ?? []) {
      if (!line.startsWith(MARKER)) continue;
      const report = JSON.parse(line.slice(MARKER.length)) as Record<string, unknown> | null;
      if (!report || report['executionId'] !== executionId) return undefined;
      const { reportId, tests, passed, failed, skipped } = report;
      if (typeof reportId !== 'string' || !reportId || seen.has(reportId)
          || !isCount(tests) || !isCount(passed) || !isCount(failed) || !isCount(skipped)
          || tests !== passed + failed + skipped) return undefined;
      seen.add(reportId);
      testsDiscovered += tests;
      testsPassed += passed;
      testsFailed += failed;
      testsSkipped += skipped;
    }
    return seen.size ? { testsDiscovered, testsPassed, testsFailed, testsSkipped } : undefined;
  },
};

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
