import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Native libtest JSON stream used by replay sandboxes. */
export function cargoTestReport(tests: number | readonly string[]): string {
  const names = typeof tests === 'number' ? Array.from({ length: tests }, (_, index) => `test_${index}`) : tests;
  return [
    { type: 'suite', event: 'started', test_count: names.length },
    ...names.flatMap((name) => [{ type: 'test', event: 'started', name }, { type: 'test', event: 'ok', name }]),
    { type: 'suite', event: 'ok', passed: names.length, failed: 0, ignored: 0, measured: 0, filtered_out: 0 },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n';
}

export async function writeVitestTestReport(reportDir: string | undefined, tests: number): Promise<void> {
  if (!reportDir) throw new Error('Missing Vitest report directory for replay');
  await writeFile(join(reportDir, 'vitest.json'), JSON.stringify({
    success: true, numTotalTests: tests, numPassedTests: tests, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    testResults: [{
      name: 'replay.test.ts',
      assertionResults: Array.from({ length: tests }, (_, index) => ({ fullName: `test ${index}`, status: 'passed' })),
    }],
  }));
}
