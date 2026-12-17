import type { LanguageTestOutput } from './types.js';

export const NODE_TEST_EVIDENCE_MARKER = 'AAMF_NODE_TESTS';
export const NODE_TEST_REPORTER_PATH = 'aamf-node-test-reporter.mjs';

// Node's aggregate includes file-load results; only file-scoped summaries describe real test cases.
export const NODE_TEST_REPORTER = `import { tap } from "node:test/reporters";

export default async function* report(source) {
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
  yield \`${NODE_TEST_EVIDENCE_MARKER} \${totals.tests} \${totals.passed} \${totals.failed} \${totals.skipped}\\n\`;
}
`;

export const nodeTestOutput: LanguageTestOutput = {
  id: 'node',
  detectFirst: true,
  parseCounts(out) {
    let matched = false;
    let discovered = 0, passed = 0, failed = 0, skipped = 0;
    const summary = new RegExp(`^${NODE_TEST_EVIDENCE_MARKER} (\\d+) (\\d+) (\\d+) (\\d+)\\r?$`, 'gm');
    for (const match of out.matchAll(summary)) {
      const tests = Number(match[1]);
      const ok = Number(match[2]);
      const errors = Number(match[3]);
      const ignored = Number(match[4]);
      if (![tests, ok, errors, ignored].every(Number.isSafeInteger) || tests !== ok + errors + ignored) continue;
      matched = true;
      discovered += tests;
      passed += ok;
      failed += errors;
      skipped += ignored;
    }
    if (matched) {
      return { testsDiscovered: discovered, testsPassed: passed, testsFailed: failed, testsSkipped: skipped };
    }
    // Native aggregate counters can credit files that never registered a test.
    return /^TAP version 13\r?$/m.test(out)
      || /^\u2139 tests \d+\r?\n\u2139 suites \d+\r?\n\u2139 pass \d+\r?\n\u2139 fail \d+\r?\n\u2139 cancelled \d+\r?\n\u2139 skipped \d+\r?\n\u2139 todo \d+\r?$/m.test(out)
      ? { testsDiscovered: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0 } : undefined;
  },
};
