import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Spec } from '../configuration.ts';
import type { TestIdentity } from '../contracts.ts';
import type { TestReportCounts, TestReporter, ToolJob } from './contract.ts';

const count = z.int().nonnegative();
export const passingTotals = z.strictObject({ total: count, passed: count, skipped: count, failed: z.literal(0) });

export class InvalidReport extends Error {}
export class NonAssertionFailure extends Error {}

export function assertReport(condition: unknown, message = 'Incomplete or inconsistent test evidence'): asserts condition {
  if (!condition) throw new InvalidReport(message);
}

export function duplicateTest({ failedTests = [], passedTests = [], skippedTests = [] }: TestReportCounts) {
  const seen = new Set<string>();
  for (const test of [...failedTests, ...passedTests, ...skippedTests]) {
    const key = JSON.stringify([test.path, test.name]);
    if (seen.has(key)) return test;
    seen.add(key);
  }
}

function verifyReport(
  job: ToolJob,
  report: TestReportCounts,
  { exitCode, alternateExit }: { exitCode: number | null; alternateExit?: number },
) {
  const { total, passed, skipped, failed } = report;
  if (exitCode !== 0) assertReport(exitCode === alternateExit && !total);
  assertReport(!report.failedTests?.length);
  passingTotals.parse({ total, passed, skipped, failed });
  assertReport(total === passed + skipped);
  if (!job.requiredTests?.length) return;
  assertReport(report.passedTests, 'Missing passedTests: protected reproducers require passing test identities');
  const duplicate = duplicateTest(report);
  if (duplicate) throw new InvalidReport(`Duplicate test name ${duplicate.name} in ${duplicate.path}`);
  for (const required of job.requiredTests) {
    const found = report.passedTests.some(test => test.path === required.path && test.name === required.name);
    assertReport(found && job.paths.includes(required.path), `Expected one passing reproducer: ${required.path} / ${required.name}`);
  }
}

export async function runTestsWithReporter(
  job: ToolJob,
  spec: Spec,
  command: string,
  reporter: TestReporter,
  vars: Record<string, string>,
  scope: string,
  onWaiver?: (id: string) => void,
) {
  const reports = await mkdtemp(join(job.root, 'reports-'));
  const extraVars = await reporter.setup?.(reports) ?? {};
  const prior = await reporter.priorPaths?.(job, command);
  const adapted = reporter.prepareCommand ? reporter.prepareCommand(command) : command;
  const { stdout, stderr = '', exitCode } = await job.run(
    adapted,
    { ...vars, ...extraVars },
    {
      reports,
      alternateExit: reporter.alternateExit,
      failedTests: reporter.attributeFailure
        ? (out, err = '') => reporter.attributeFailure!(job, out, err)
        : undefined,
    },
  );
  const result = await reporter.parse(job, stdout, stderr, reports, prior);
  verifyReport(job, result, { exitCode, alternateExit: reporter.alternateExit });
  const summary = `${reporter.id}: ${result.passed} passed, ${result.skipped} skipped`;
  if (result.passed) return summary;
  const waiver = spec.policy.waivers.find(item => item.scope === `zero-tests:${scope}`);
  assertReport(!result.total && waiver, `No tests passed (${summary})`);
  onWaiver?.(waiver.id);
  return `${summary}; waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
}

export type { TestIdentity };
