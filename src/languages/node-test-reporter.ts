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
