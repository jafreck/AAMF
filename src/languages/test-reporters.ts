import type { LanguageTestOutput, TestCounts, TestFailure } from './types.js';

const counts = (passed: number, failed: number, skipped: number, discovered = passed + failed + skipped): TestCounts => ({
  testsDiscovered: discovered, testsPassed: passed, testsFailed: failed, testsSkipped: skipped,
});

function failureMatch(pattern: RegExp, line: string): TestFailure | undefined {
  const match = pattern.exec(line);
  return match?.[1] ? { subject: match[1], reason: (match[2] ?? '').trim() || 'test failed' } : undefined;
}

export const cargoTestOutput: LanguageTestOutput = {
  id: 'cargo',
  parseCounts(out) {
    let matched = false;
    let passed = 0, failed = 0, skipped = 0;
    for (const m of out.matchAll(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored;/gi)) {
      matched = true;
      passed += Number(m[1]);
      failed += Number(m[2]);
      skipped += Number(m[3]);
    }
    return matched ? counts(passed, failed, skipped) : undefined;
  },
  passingNames(stdout) {
    const seen = new Set<string>();
    const passing = new Set<string>();
    for (const [, name, outcome] of stdout.matchAll(/^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED|ignored)(?=\s|$)/gm)) {
      if (!name) continue;
      if (seen.has(name)) passing.delete(name);
      else if (outcome === 'ok') passing.add(name);
      seen.add(name);
    }
    return [...passing];
  },
  parseFailure: (line) => failureMatch(/^test\s+(\S+)\s+\.\.\.\s+FAILED\b(.*)$/, line),
  isSummary: (line) => /^(?:test result:\s*(?:ok|FAILED)\b|failures:\s*$)/i.test(line),
};

export const dotnetTestOutput: LanguageTestOutput = {
  id: 'dotnet',
  parseCounts(out) {
    let matched = false;
    let passed = 0, failed = 0, skipped = 0, total = 0;
    for (const m of out.matchAll(/(?:Passed!|Failed!)\s*-\s*Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/gi)) {
      matched = true;
      failed += Number(m[1]);
      passed += Number(m[2]);
      skipped += Number(m[3]);
      total += Number(m[4]);
    }
    if (matched) return counts(passed, failed, skipped, total);
    const totalMatch = /Total tests:\s*(\d+)/i.exec(out);
    if (!totalMatch) return undefined;
    return counts(Number(/^\s*Passed:\s*(\d+)/im.exec(out)?.[1] ?? 0), Number(/^\s*Failed:\s*(\d+)/im.exec(out)?.[1] ?? 0), Number(/^\s*Skipped:\s*(\d+)/im.exec(out)?.[1] ?? 0), Number(totalMatch[1]));
  },
};

export const vitestOutput: LanguageTestOutput = {
  id: 'vitest',
  parseCounts(out) {
    let last: string | undefined;
    for (const m of out.matchAll(/^\s*Tests\s+(.+)$/gm)) {
      if (/\(\d+\)/.test(m[1]!) && /(?:passed|failed|skipped|todo)/.test(m[1]!)) last = m[1];
    }
    if (!last) return undefined;
    const passed = Number(/(\d+)\s+passed/.exec(last)?.[1] ?? 0);
    const failed = Number(/(\d+)\s+failed/.exec(last)?.[1] ?? 0);
    const skipped = Number(/(\d+)\s+(?:skipped|todo)/.exec(last)?.[1] ?? 0);
    return counts(passed, failed, skipped, Number(/\((\d+)\)/.exec(last)?.[1] ?? passed + failed + skipped));
  },
};

export const jestOutput: LanguageTestOutput = {
  id: 'jest',
  parseCounts(out) {
    let last: RegExpExecArray | undefined;
    for (const m of out.matchAll(/^\s*Tests:\s+(.+?,\s*(\d+)\s+total)\s*$/gm)) last = m;
    if (!last) return undefined;
    const s = last[1]!;
    return counts(Number(/(\d+)\s+passed/.exec(s)?.[1] ?? 0), Number(/(\d+)\s+failed/.exec(s)?.[1] ?? 0), Number(/(\d+)\s+(?:skipped|pending|todo)/.exec(s)?.[1] ?? 0), Number(last[2]));
  },
};

export const pytestOutput: LanguageTestOutput = {
  id: 'pytest',
  parseCounts(out) {
    if (/\bno tests ran\b/i.test(out) || /\bcollected\s+0\s+items\b/i.test(out)) return counts(0, 0, 0, 0);
    let last: string | undefined;
    for (const m of out.matchAll(/=+\s*([^=\n]+?\b(?:passed|failed|error|skipped|xfailed|xpassed)\b[^=\n]*?)\s+in\s+[0-9.]+s\s*=+/gi)) last = m[1];
    if (!last) return undefined;
    return counts(Number(/(\d+)\s+passed/.exec(last)?.[1] ?? 0), Number(/(\d+)\s+failed/.exec(last)?.[1] ?? 0) + Number(/(\d+)\s+errors?/.exec(last)?.[1] ?? 0), Number(/(\d+)\s+skipped/.exec(last)?.[1] ?? 0));
  },
};

export const goTestOutput: LanguageTestOutput = {
  id: 'go',
  parseCounts(out) {
    const pass = out.match(/^---\s+PASS:\s+/gm)?.length ?? 0;
    const fail = out.match(/^---\s+FAIL:\s+/gm)?.length ?? 0;
    const skip = out.match(/^---\s+SKIP:\s+/gm)?.length ?? 0;
    return pass + fail + skip > 0 ? counts(pass, fail, skip) : undefined;
  },
  parseFallbackCounts(out) {
    let okPkgs = 0, failPkgs = 0, saw = false;
    for (const line of out.split(/\r?\n/)) {
      if (/^\?\s+\S+\s+\[no test files\]/.test(line)) saw = true;
      else if (/^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(?=\s|$)/.test(line)) {
        saw = true;
        if (!/\[no tests to run\]/.test(line)) okPkgs++;
      }
      else if (/^FAIL\s+\S+/.test(line)) { saw = true; failPkgs++; }
    }
    return saw ? counts(okPkgs, failPkgs, 0) : undefined;
  },
  parseFailure: (line) => failureMatch(/^---\s+FAIL:\s+(\S+)(.*)$/, line),
};
