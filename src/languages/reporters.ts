import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { TestReportCounts, TestReporter, ToolJob } from './contract.ts';

const count = z.int().nonnegative();
export const passingTotals = z.strictObject({ total: count, passed: count, skipped: count, failed: z.literal(0) });

export class InvalidReport extends Error {}

export function assertReport(condition: unknown, message = 'Incomplete or inconsistent test evidence'): asserts condition {
  if (!condition) throw new InvalidReport(message);
}

function verifyReport(
  report: TestReportCounts,
  { exitCode, alternateExit }: { exitCode: number | null; alternateExit?: number },
) {
  const { total, passed, skipped, failed } = report;
  if (exitCode !== 0) assertReport(exitCode === alternateExit && !total);
  passingTotals.parse({ total, passed, skipped, failed });
  assertReport(total === passed + skipped);
}

export async function runTestsWithReporter(
  job: ToolJob,
  command: string,
  reporter: TestReporter,
  vars: Record<string, string>,
) {
  const reports = await mkdtemp(join(job.root, 'reports-'));
  const extraVars = await reporter.setup?.(reports) ?? {};
  const prior = await reporter.priorPaths?.(job, command);
  const adapted = reporter.prepareCommand ? reporter.prepareCommand(command) : command;
  const { stdout, stderr = '', exitCode } = await job.run(
    adapted,
    { ...vars, ...extraVars },
    { reports, alternateExit: reporter.alternateExit },
  );
  const result = await reporter.parse(job, stdout, stderr, reports, prior);
  verifyReport(result, { exitCode, alternateExit: reporter.alternateExit });
  const summary = `${reporter.id}: ${result.passed} passed, ${result.skipped} skipped`;
  assertReport(result.passed > 0, `No tests passed (${summary})`);
  return summary;
}
