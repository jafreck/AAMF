import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BUILT_IN_LANGUAGE_METADATA } from './metadata.js';
import { TEST_EXECUTION_ENV } from './node-test-reporter.js';
import { TEST_REPORT_DIR_ENV } from './test-reporters.js';
import type { LanguagePackMetadata, TestFailure, TestReport } from './types.js';

const builtInReporters = [...new Set(BUILT_IN_LANGUAGE_METADATA.flatMap((pack) => pack.testOutputs ?? []))];
const zeroTests: TestReport = { testsDiscovered: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0 };
const maxReportBytes = 16 * 1024 * 1024;

export async function prepareTestEvidence(
  cwd: string,
  command: string,
  explicitRunner: string | undefined,
  pack?: Pick<LanguagePackMetadata, 'testOutputs' | 'defaultTestRunner'>,
) {
  const runner = explicitRunner ?? pack?.defaultTestRunner;
  const adapter = (pack?.testOutputs ?? []).find((reporter) => reporter.id === runner)
    ?? builtInReporters.find((reporter) => reporter.id === runner);
  const executionId = randomUUID();
  const reportDir = adapter?.parseReport && adapter.files ? join(cwd, `.aamf-test-report-${executionId}`) : undefined;
  if (reportDir) await mkdir(reportDir, { mode: 0o700 });
  const directoryIdentity = reportDir ? await lstat(reportDir) : undefined;
  const prepared = adapter?.prepare?.(command) ?? command;

  return {
    command: prepared,
    env: {
      [TEST_EXECUTION_ENV]: executionId,
      [TEST_REPORT_DIR_ENV]: reportDir,
    },
    async read(stdout: string, finished: boolean) {
      const base = { testRunner: runner ?? 'unsupported', ...zeroTests, testEvidenceInstructions: adapter?.reportInstructions };
      if (!adapter?.parseReport) return { ...base, testEvidenceStatus: 'unsupported' };
      if (!finished) return { ...base, testEvidenceStatus: 'interrupted' };
      let reports: readonly string[];
      try {
        if (reportDir && directoryIdentity && adapter.files) {
          const current = await lstat(reportDir);
          if (!current.isDirectory() || current.ino !== directoryIdentity.ino || current.dev !== directoryIdentity.dev) {
            return { ...base, testEvidenceStatus: 'invalid' };
          }
          const pattern = adapter.files;
          const names = (await readdir(reportDir)).filter(
            (name) => typeof pattern === 'string' ? name === pattern : pattern.test(name),
          ).sort();
          reports = await Promise.all(names.map(async (name) => {
            const file = await open(join(reportDir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
              const info = await file.stat();
              if (!info.isFile() || info.nlink !== 1 || info.size > maxReportBytes) throw new Error('Invalid test report file');
              return await file.readFile('utf8');
            } finally {
              await file.close();
            }
          }));
        } else {
          reports = stdout.trim() ? [stdout] : [];
        }
        if (!reports.length) return { ...base, testEvidenceStatus: 'missing' };
        const report = adapter.parseReport(reports, executionId);
        if (!report || !validCounts(report)) return { ...base, testEvidenceStatus: 'invalid' };
        return { ...base, ...report, testEvidenceStatus: 'verified' };
      } catch {
        return { ...base, testEvidenceStatus: 'invalid' };
      }
    },
    async cleanup() {
      if (reportDir) await rm(reportDir, { recursive: true, force: true });
    },
  };
}

function validCounts(report: TestReport): boolean {
  return [report.testsDiscovered, report.testsPassed, report.testsFailed, report.testsSkipped]
    .every((count) => Number.isSafeInteger(count) && count >= 0)
    && report.testsDiscovered === report.testsPassed + report.testsFailed + report.testsSkipped;
}

export function parseRunnerFailure(line: string): TestFailure | undefined {
  for (const reporter of builtInReporters) {
    const failure = reporter.parseFailure?.(line);
    if (failure) return failure;
  }
  return undefined;
}

export function isRunnerSummary(line: string): boolean {
  return builtInReporters.some((reporter) => reporter.isSummary?.(line));
}
