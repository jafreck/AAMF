import { stripVTControlCharacters } from 'node:util';
import { BUILT_IN_LANGUAGE_METADATA } from './metadata.js';
import type { LanguagePackMetadata, TestCounts, TestFailure } from './types.js';

const builtInReporters = [...new Set(BUILT_IN_LANGUAGE_METADATA.flatMap((pack) => pack.testOutputs ?? []))];

export interface ParsedTestCounts extends TestCounts {
  readonly runner: string;
}

export interface ParsedTestOutput extends ParsedTestCounts {
  readonly passedTestNames?: readonly string[];
}

export function parseTestOutput(
  stdout: string,
  stderr: string,
  runner = 'auto',
  pack?: Pick<LanguagePackMetadata, 'testOutputs'>,
): ParsedTestOutput {
  const cleanStdout = stripVTControlCharacters(stdout);
  const combined = `${cleanStdout}\n${stripVTControlCharacters(stderr)}`;
  const reporters = [...new Set([...(pack?.testOutputs ?? []), ...builtInReporters])]
    .sort((a, b) => Number(b.detectFirst ?? false) - Number(a.detectFirst ?? false));
  for (const useFallback of [false, true]) {
    for (const reporter of reporters) {
      if (runner !== 'auto' && reporter.id !== runner) continue;
      const parsed = useFallback ? reporter.parseFallbackCounts?.(combined) : reporter.parseCounts(combined);
      if (!parsed) continue;
      const passing = reporter.passingNames?.(cleanStdout);
      return { runner: reporter.id, ...parsed, ...(passing?.length ? { passedTestNames: passing } : {}) };
    }
  }
  return { runner: runner === 'auto' ? 'unknown' : runner, testsDiscovered: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0 };
}

export function parseTestCounts(stdout: string, stderr: string, runner?: string): ParsedTestCounts {
  const { passedTestNames: _passedTestNames, ...counts } = parseTestOutput(stdout, stderr, runner);
  return counts;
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
